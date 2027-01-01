import { ALL_SCOPE, CounterBatch, UNIQUE_EVENT } from './counters.js';
import { hmacHex, randomHex } from './crypto.js';
import { compiledEvents, type EventDefinitions, normalizeProps } from './events.js';
import { addressPrefix, type ClientIpOptions, clientIpReader } from './ip.js';
import { hourToEpoch, MAX_BODY_BYTES, parseEnvelope, parseEvent, utcDay } from './protocol.js';
import { memorySalt, storageSalt } from './salt.js';
import type {
  AppCheckVerifier,
  Day,
  Logger,
  RateLimiter,
  StorageAdapter,
  UniqueRecord,
} from './types.js';

export interface RateLimitContext {
  /**
   * HMAC of the client address (IPv6 cut to `ipv6Prefix`) and the UTC day,
   * under `rateLimitSecret`; `undefined` when no IP is known.
   */
  ipHash: string | undefined;
  request: Request;
}

export interface DailyUniquesOptions {
  /**
   * Also count daily uniques per event. Each event gets its own hash, so a
   * visitor's hashes can't be matched by value; the records of one request
   * are still written together (see the README on database logs).
   */
  perEvent?: boolean;
  /**
   * Where the day's random salt is kept. Default `'memory'`: only in this
   * process and never written, so each instance, and each restart, counts a
   * visitor again. `'storage'`: in the storage, shared by all instances, so a
   * visitor counts once a day; needs a storage with `dailySalt`. The salt then
   * sits next to the hashes it can reverse, and can outlive its day in
   * replication logs and backups: see "Salt in storage" in the README.
   */
  salt?: 'memory' | 'storage';
}

export interface IngestOptions extends ClientIpOptions {
  /** The app's allowlist, from `defineEvents`. */
  events: EventDefinitions;
  /**
   * Which app versions are stored with the counters, e.g.
   * `(v) => RELEASED.has(v)`. Any other version is dropped and its events are
   * counted without one. Default: no version is stored.
   */
  acceptAppVersion?: (version: string) => boolean;
  storage: StorageAdapter;
  /** A verifier such as `firebaseAppCheckVerifier(...)`, or `false` to turn the check off. */
  appCheck: AppCheckVerifier | false;
  /** Header that carries the App Check token. Default `x-firebase-appcheck`. */
  appCheckHeader?: string;
  /** A limiter such as `memoryRateLimiter(...)`, or `false` to turn it off. */
  rateLimit: RateLimiter | false;
  /**
   * Key the limiter counts by. Default: `ipHash`; requests with no known IP
   * then skip the limiter, so they don't all share one bucket.
   */
  rateLimitKey?: (context: RateLimitContext) => string;
  /**
   * Secret (at least 32 characters) that `ipHash` is keyed with. Give every
   * instance the same one when they share a limiter store. Default: random
   * per process.
   */
  rateLimitSecret?: string;
  /** IPv6 prefix length the rate limit and daily uniques count by. Default 64. */
  ipv6Prefix?: number;
  /** Count approximate daily unique visitors. Off by default. */
  dailyUniques?: boolean | DailyUniquesOptions;
  /** Default `console`. Nothing logged ever holds an IP or a token. */
  logger?: Logger;
  /** Called with storage and verifier failures. Default: `logger.error`. */
  onError?: (error: unknown) => void;
  /** @internal clock, for tests */
  now?: () => Date;
}

/** Runtime facts the Web `Request` doesn't carry. */
export interface ClientInfo {
  /** Socket address, e.g. Bun's `server.requestIP(req)?.address`. */
  ip?: string;
}

export type IngestHandler = (request: Request, info?: ClientInfo) => Promise<Response>;

const HOUR_MS = 3_600_000;
// The client keeps events in memory only, so anything older is a replay or a broken clock.
const MAX_EVENT_AGE_MS = 72 * HOUR_MS;
const MAX_CLOCK_SKEW_MS = HOUR_MS;

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
  });
}

class PayloadTooLarge extends Error {}

async function readBody(request: Request, limit: number): Promise<string> {
  if (!request.body) return '';
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > limit) {
      await reader.cancel().catch(() => {});
      throw new PayloadTooLarge();
    }
    chunks.push(value);
  }
  const all = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    all.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder('utf-8', { fatal: true }).decode(all);
}

type CountUniques = (
  address: string,
  userAgent: string,
  today: Day,
  events: Set<string>,
) => Promise<void>;

/** The day's salt, from process memory or shared through the storage. */
function saltSource(
  storage: StorageAdapter,
  saltIn: 'memory' | 'storage',
  now: () => number,
): (day: Day) => string | undefined | Promise<string | undefined> {
  if (saltIn === 'memory') return memorySalt(now);
  // A typo must not fall back to another trade-off than the one asked for.
  if (saltIn !== 'storage') {
    throw new TypeError("createIngestHandler: dailyUniques.salt must be 'memory' or 'storage'");
  }
  const { dailySalt } = storage;
  if (!dailySalt) {
    throw new TypeError(
      "createIngestHandler: dailyUniques.salt 'storage' needs a storage adapter with dailySalt (for MongoDB, set collections.salts)",
    );
  }
  return storageSalt((day, candidate) => dailySalt.call(storage, day, candidate), now);
}

function uniqueCounter(
  storage: StorageAdapter,
  option: true | DailyUniquesOptions,
  onError: (error: unknown) => void,
  now: () => Date,
): CountUniques {
  const { recordUniques, purgeUniquesBefore } = storage;
  if (!recordUniques || !purgeUniquesBefore) {
    throw new TypeError(
      'createIngestHandler: dailyUniques needs a storage adapter with recordUniques and purgeUniquesBefore (for MongoDB, set collections.uniques)',
    );
  }
  const { perEvent = false, salt: saltIn = 'memory' } = option === true ? {} : option;
  const saltOf = saltSource(storage, saltIn, () => now().getTime());
  let purgedThrough: Day | undefined;

  return async (address, userAgent, today, events) => {
    const salt = await saltOf(today);
    // The request's day ended, e.g. while it waited on storage: there is no
    // salt for it, so the visitor isn't counted. That is expected, not an error.
    if (salt === undefined) return;
    const scopes = [ALL_SCOPE, ...(perEvent ? events : [])];
    const records: UniqueRecord[] = await Promise.all(
      scopes.map(async (scope) => ({
        day: today,
        scope,
        // The scope is part of the message, so a visitor's hashes differ per scope.
        hash: await hmacHex(salt, `${scope}\n${address}\n${userAgent}`),
      })),
    );
    const counters = new CounterBatch();
    for (const { day, scope } of await recordUniques.call(storage, records)) {
      counters.add({
        day,
        event: UNIQUE_EVENT,
        props: scope === ALL_SCOPE ? {} : { event: scope },
      });
    }
    if (counters.size > 0) await storage.increment(counters.toArray());
    if (purgedThrough !== today) {
      purgedThrough = today;
      purgeUniquesBefore.call(storage, today).catch(onError);
    }
  };
}

/**
 * Builds the `/v1/events` handler: a Web-standard `(Request) => Promise<Response>`
 * for Bun.serve, Deno, Hono or Node 22+ (`quiet-analytics/node` covers
 * `node:http` and Express).
 *
 * Checks run in this order: method, size, App Check token, rate limit, then
 * the envelope and each event's schema. The client IP lives only in memory for
 * the request; the only things written are counters (and, when daily uniques
 * are on, that day's salted hashes, and its salt with `salt: 'storage'`). The
 * database's oplog and backups also keep when each write happened: see the
 * README.
 */
export function createIngestHandler(options: IngestOptions): IngestHandler {
  const { storage } = options;
  const events = options.events && compiledEvents(options.events);
  if (!events) {
    throw new TypeError('createIngestHandler: pass `events` from defineEvents()');
  }
  if (!storage || typeof storage.increment !== 'function') {
    throw new TypeError('createIngestHandler: pass a `storage` adapter');
  }
  if (options.appCheck === undefined) {
    throw new TypeError(
      'createIngestHandler: set `appCheck` to a verifier, or to `false` to turn it off',
    );
  }
  if (options.rateLimit === undefined) {
    throw new TypeError(
      'createIngestHandler: set `rateLimit` to a limiter, or to `false` to turn it off',
    );
  }
  const logger: Logger = options.logger ?? console;
  const onError = options.onError ?? ((error) => logger.error('quiet-analytics:', error));
  const now = options.now ?? (() => new Date());
  const appCheck = options.appCheck;
  const appCheckHeader = options.appCheckHeader ?? 'x-firebase-appcheck';
  const rateLimit = options.rateLimit;
  const rateLimitKey = options.rateLimitKey;
  const rateLimitSecret = options.rateLimitSecret ?? randomHex(32);
  if (rateLimitSecret.length < 32) {
    throw new TypeError('createIngestHandler: rateLimitSecret needs at least 32 characters');
  }
  const ipv6Prefix = options.ipv6Prefix ?? 64;
  if (!Number.isInteger(ipv6Prefix) || ipv6Prefix < 1 || ipv6Prefix > 128) {
    throw new TypeError('createIngestHandler: ipv6Prefix must be an integer from 1 to 128');
  }
  const clientIp = clientIpReader(options);
  const countUniques = options.dailyUniques
    ? uniqueCounter(storage, options.dailyUniques, onError, now)
    : undefined;
  if (appCheck === false) {
    logger.warn('quiet-analytics: App Check verification is turned off (appCheck: false)');
  }
  if (rateLimit === false) {
    logger.warn('quiet-analytics: rate limiting is turned off (rateLimit: false)');
  }

  let warnedNoIp = false;

  return async function ingest(request, info) {
    if (request.method !== 'POST') {
      return new Response(null, { status: 405, headers: { allow: 'POST' } });
    }
    const contentType = request.headers.get('content-type') ?? '';
    if (!/^application\/json\s*(;|$)/i.test(contentType)) {
      return json(415, { error: 'content-type must be application/json' });
    }
    const declaredLength = Number(request.headers.get('content-length') ?? 0);
    if (declaredLength > MAX_BODY_BYTES) return json(413, { error: 'body too large' });

    if (appCheck !== false) {
      const token = request.headers.get(appCheckHeader);
      let valid = false;
      try {
        valid = !!token && (await appCheck(token));
      } catch (error) {
        onError(error);
        return json(503, { error: 'token verification unavailable' });
      }
      if (!valid) return json(401, { error: 'invalid app check token' });
    }

    // The IP is read once and kept in local variables only.
    const ip = clientIp(request, info?.ip);
    if (!ip && !warnedNoIp) {
      warnedNoIp = true;
      logger.error(
        'quiet-analytics: no client IP (pass { ip } to the handler, or check trustProxyHeader and proxyHops); rate limiting by IP and daily uniques are skipped',
      );
    }

    if (rateLimit !== false) {
      // The day is part of the message, so a stored key can't follow anyone across days.
      const ipHash = ip
        ? await hmacHex(rateLimitSecret, `${utcDay(now())}\n${addressPrefix(ip, ipv6Prefix)}`)
        : undefined;
      const key = rateLimitKey ? rateLimitKey({ ipHash, request }) : ipHash;
      if (key !== undefined) {
        let allowed = false;
        try {
          allowed = await rateLimit.consume(key);
        } catch (error) {
          onError(error);
          return json(503, { error: 'rate limiter unavailable' });
        }
        if (!allowed) return json(429, { error: 'rate limited' });
      }
    }

    let body: unknown;
    try {
      body = JSON.parse(await readBody(request, MAX_BODY_BYTES));
    } catch (error) {
      if (error instanceof PayloadTooLarge) return json(413, { error: 'body too large' });
      return json(400, { error: 'body must be JSON' });
    }
    const envelope = parseEnvelope(body);
    if (!envelope.ok) return json(400, { error: envelope.reason });
    const { batch } = envelope;

    const nowDate = now();
    const nowMs = nowDate.getTime();
    // Only versions the app lists are stored, so the field can't carry an identifier.
    const appVersion =
      batch.appVersion !== undefined && options.acceptAppVersion?.(batch.appVersion)
        ? batch.appVersion
        : undefined;
    const counters = new CounterBatch();
    const acceptedEvents = new Set<string>();
    let accepted = 0;
    for (const raw of batch.events) {
      const event = parseEvent(raw);
      if (!event) continue;
      const start = hourToEpoch(event.hour);
      if (start < nowMs - MAX_EVENT_AGE_MS || start > nowMs + MAX_CLOCK_SKEW_MS) continue;
      const props = normalizeProps(events, event.name, event.props);
      if (!props) continue;
      counters.add({
        day: event.hour.slice(0, 10),
        hour: Number(event.hour.slice(11, 13)),
        event: event.name,
        props,
        ...(appVersion !== undefined ? { appVersion } : {}),
      });
      acceptedEvents.add(event.name);
      accepted++;
    }
    const rejected = batch.events.length - accepted;

    if (accepted === 0) return json(202, { accepted, rejected });
    try {
      await storage.increment(counters.toArray());
    } catch (error) {
      onError(error);
      return json(500, { error: 'storage failed' });
    }
    // After the counters, so a retry of a failed write still finds the visitor
    // new. Uniques are best effort: failing here must not make the client
    // resend events that are already counted.
    if (countUniques && ip) {
      try {
        await countUniques(
          addressPrefix(ip, ipv6Prefix),
          request.headers.get('user-agent') ?? '',
          utcDay(nowDate),
          acceptedEvents,
        );
      } catch (error) {
        onError(error);
      }
    }
    return json(202, { accepted, rejected });
  };
}
