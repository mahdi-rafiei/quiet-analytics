import { describe, expect, it, vi } from 'vitest';
import {
  type EventDefinitions,
  type IngestOptions,
  memoryRateLimiter,
  type StorageAdapter,
} from '../src/index.js';
import { batch, NOW, post, setup } from './helpers.js';

const open = { name: 'app_open', hour: '2026-11-29T20' };

function recordKeys(overrides: Partial<IngestOptions> = {}) {
  const keys: string[] = [];
  const result = setup({ rateLimit: { consume: (key) => keys.push(key) > 0 }, ...overrides });
  return { ...result, keys };
}

describe('createIngestHandler: setup', () => {
  it('requires appCheck and rateLimit to be set explicitly', () => {
    // biome-ignore lint/suspicious/noExplicitAny: missing on purpose
    expect(() => setup({ appCheck: undefined as any })).toThrow(/appCheck/);
    // biome-ignore lint/suspicious/noExplicitAny: missing on purpose
    expect(() => setup({ rateLimit: undefined as any })).toThrow(/rateLimit/);
  });

  it('warns once for each guard turned off', () => {
    const { logger } = setup();
    expect(logger.warnings).toHaveLength(2);
  });

  it('requires events made by defineEvents', () => {
    expect(() => setup({ events: {} as EventDefinitions })).toThrow(/defineEvents/);
  });

  it('fails at startup when dailyUniques has no uniques storage', () => {
    const storage: StorageAdapter = { increment: async () => {} };
    expect(() => setup({ storage, dailyUniques: true })).toThrow(/dailyUniques/);
  });

  it('fails at startup when the salt is asked from a storage without dailySalt', () => {
    const storage: StorageAdapter = {
      increment: async () => {},
      recordUniques: async (records) => records,
      purgeUniquesBefore: async () => {},
    };
    expect(() => setup({ storage, dailyUniques: { salt: 'storage' } })).toThrow(/dailySalt/);
    for (const dailyUniques of [true, {}, { salt: 'memory' as const }]) {
      expect(() => setup({ storage, dailyUniques })).not.toThrow();
    }
  });

  it('rejects an unknown salt place instead of falling back to memory', () => {
    // biome-ignore lint/suspicious/noExplicitAny: invalid on purpose
    expect(() => setup({ dailyUniques: { salt: 'database' as any } })).toThrow(/salt must be/);
  });
});

describe('createIngestHandler: requests', () => {
  it('counts accepted events and merges identical ones', async () => {
    const { ingest, storage } = setup();
    const res = await ingest(
      post({
        v: 1,
        events: [
          open,
          open,
          { name: 'note_created', hour: '2026-11-29T20', props: { kind: 'audio' } },
          { name: 'note_created', hour: '2026-11-29T20', props: { kind: 'video' } },
          { name: 'unknown_event', hour: '2026-11-29T20' },
        ],
      }),
    );
    expect(res.status).toBe(202);
    expect(await res.json()).toEqual({ accepted: 3, rejected: 2 });
    const stored = [...storage.counters.values()];
    expect(stored).toHaveLength(2);
    expect(stored.find((c) => c.event === 'app_open')).toMatchObject({
      day: '2026-11-29',
      hour: 20,
      props: {},
      count: 2,
    });
  });

  it('stores only the app versions the app accepts', async () => {
    const released = new Set(['1.4.0']);
    const { ingest, storage } = setup({ acceptAppVersion: (v) => released.has(v) });
    await ingest(post({ ...batch(open), appVersion: '1.4.0' }));
    await ingest(post({ ...batch(open), appVersion: '9.9.9' }));
    const versions = [...storage.counters.values()].map((c) => [c.appVersion, c.count]);
    expect(versions).toEqual([
      ['1.4.0', 1],
      [undefined, 1],
    ]);
  });

  it('stores no app version by default', async () => {
    const { ingest, storage } = setup();
    expect(await (await ingest(post({ ...batch(open), appVersion: '1.4.0' }))).json()).toEqual({
      accepted: 1,
      rejected: 0,
    });
    expect([...storage.counters.values()][0]).not.toHaveProperty('appVersion');
  });

  it('rejects events too old or in the future', async () => {
    const { ingest } = setup();
    const res = await ingest(
      post(
        batch(
          { name: 'app_open', hour: '2026-11-26T19' },
          { name: 'app_open', hour: '2026-11-26T21' },
          { name: 'app_open', hour: '2026-11-29T21' },
          { name: 'app_open', hour: '2026-11-29T22' },
        ),
      ),
    );
    expect(await res.json()).toEqual({ accepted: 2, rejected: 2 });
  });

  it.each([
    ['GET', 405],
    ['PUT', 405],
  ])('answers %s with %d', async (method, status) => {
    const { ingest } = setup();
    const res = await ingest(new Request('http://test/v1/events', { method }));
    expect(res.status).toBe(status);
  });

  it('answers 415 without a JSON content type', async () => {
    const { ingest } = setup();
    const res = await ingest(post(batch(open), { 'content-type': 'text/plain' }));
    expect(res.status).toBe(415);
  });

  it('answers 400 for broken JSON or a bad envelope', async () => {
    const { ingest } = setup();
    expect((await ingest(post('{"v":1,'))).status).toBe(400);
    expect((await ingest(post({ v: 1, events: [] }))).status).toBe(400);
  });

  it('answers 413 above 32 KB, declared or streamed', async () => {
    const { ingest } = setup();
    const big = JSON.stringify(batch({ ...open, props: { kind: 'x'.repeat(40_000) } }));
    expect((await ingest(post(big))).status).toBe(413);
    const stream = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(new TextEncoder().encode(big));
        c.close();
      },
    });
    const streamed = new Request('http://test/v1/events', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: stream,
      duplex: 'half',
    } as RequestInit);
    expect((await ingest(streamed)).status).toBe(413);
  });

  it('answers 500 when storage fails, so the client retries', async () => {
    const failing: StorageAdapter = { increment: () => Promise.reject(new Error('down')) };
    const { ingest, logger } = setup({ storage: failing });
    expect((await ingest(post(batch(open)), { ip: '1.1.1.1' })).status).toBe(500);
    expect(logger.errors).toHaveLength(1);
  });
});

describe('createIngestHandler: App Check', () => {
  const appCheck = async (token: string) => token === 'good';

  it('answers 401 for a missing or bad token and never calls storage', async () => {
    const { ingest, storage } = setup({ appCheck });
    expect((await ingest(post(batch(open)))).status).toBe(401);
    expect((await ingest(post(batch(open), { 'x-firebase-appcheck': 'bad' }))).status).toBe(401);
    expect(storage.counters.size).toBe(0);
  });

  it('accepts a good token, also from a custom header', async () => {
    const { ingest } = setup({ appCheck, appCheckHeader: 'x-token' });
    expect((await ingest(post(batch(open), { 'x-token': 'good' }))).status).toBe(202);
  });

  it('answers 503 when the verifier throws', async () => {
    const { ingest } = setup({ appCheck: () => Promise.reject(new Error('jwks down')) });
    expect((await ingest(post(batch(open), { 'x-firebase-appcheck': 't' }))).status).toBe(503);
  });

  it('checks the token before the rate limit', async () => {
    const consume = vi.fn(() => true);
    const { ingest } = setup({ appCheck, rateLimit: { consume } });
    await ingest(post(batch(open)));
    expect(consume).not.toHaveBeenCalled();
  });
});

describe('createIngestHandler: rate limit and IP', () => {
  it('limits by a salted IP hash, never the raw IP', async () => {
    const keys: string[] = [];
    const { ingest } = setup({
      rateLimit: {
        consume: (key) => {
          keys.push(key);
          return keys.length <= 1;
        },
      },
    });
    expect((await ingest(post(batch(open)), { ip: '203.0.113.7' })).status).toBe(202);
    expect((await ingest(post(batch(open)), { ip: '203.0.113.7' })).status).toBe(429);
    expect(keys[0]).toMatch(/^[0-9a-f]{64}$/);
    expect(keys[0]).toBe(keys[1]);
    expect(keys.join()).not.toContain('203.0.113.7');
  });

  it('reads the IP from the trusted header, rightmost hop first', async () => {
    const { ingest, keys } = recordKeys({ trustProxyHeader: 'x-forwarded-for' });
    const send = (xff: string, ip: string) =>
      ingest(post(batch(open), { 'x-forwarded-for': xff }), { ip });
    await send('spoofed, 198.51.100.1', '10.0.0.1');
    await send('other, 198.51.100.1', '10.0.0.2');
    await send('spoofed, 198.51.100.2', '10.0.0.1');
    expect(keys[0]).toMatch(/^[0-9a-f]{64}$/);
    expect(keys[1]).toBe(keys[0]);
    expect(keys[2]).toMatch(/^[0-9a-f]{64}$/);
    expect(keys[2]).not.toBe(keys[0]);
  });

  it('drops the port a proxy adds, and ignores an entry that is not an address', async () => {
    const { ingest, keys, logger } = recordKeys({ trustProxyHeader: 'x-forwarded-for' });
    const send = (xff: string) => ingest(post(batch(open), { 'x-forwarded-for': xff }));
    await send('203.0.113.7:40000');
    await send('203.0.113.7:40001');
    await send('203.0.113.7');
    await send('[2001:db8:1:2::1]:443');
    await send('[2001:db8:1:2::2]:444');
    await send('unknown');
    expect(keys).toHaveLength(5);
    expect(new Set(keys.slice(0, 3)).size).toBe(1);
    expect(keys[4]).toBe(keys[3]);
    expect(keys[3]).not.toBe(keys[0]);
    expect(logger.errors).toHaveLength(1);
  });

  it('counts proxyHops from the right', async () => {
    const { ingest, keys } = recordKeys({ trustProxyHeader: 'x-forwarded-for', proxyHops: 2 });
    const send = (xff: string) => ingest(post(batch(open), { 'x-forwarded-for': xff }));
    await send('spoofed, 198.51.100.1, 10.0.0.5');
    await send('198.51.100.1, 10.0.0.6');
    await send('198.51.100.1');
    expect(keys).toHaveLength(2);
    expect(keys[1]).toBe(keys[0]);
  });

  it('skips the limiter and logs when the trusted header is missing', async () => {
    const { ingest, keys, logger } = recordKeys({ trustProxyHeader: 'x-forwarded-for' });
    expect((await ingest(post(batch(open)), { ip: '10.0.0.1' })).status).toBe(202);
    expect(keys).toEqual([]);
    expect(logger.errors).toHaveLength(1);
  });

  it('checks proxyHops, ipv6Prefix and rateLimitSecret at startup', () => {
    expect(() => setup({ proxyHops: 1.5 })).toThrow(/proxyHops/);
    expect(() => setup({ proxyHops: 0 })).toThrow(/proxyHops/);
    expect(() => setup({ ipv6Prefix: 129 })).toThrow(/ipv6Prefix/);
    expect(() => setup({ rateLimitSecret: 'short' })).toThrow(/rateLimitSecret/);
  });

  it('counts a whole IPv6 /64 as one client', async () => {
    const { ingest, keys } = recordKeys();
    await ingest(post(batch(open)), { ip: '2001:db8:1:2::1' });
    await ingest(post(batch(open)), { ip: '2001:db8:1:2:ffff:abcd:1234:5678' });
    await ingest(post(batch(open)), { ip: '2001:db8:1:3::1' });
    await ingest(post(batch(open)), { ip: '::ffff:203.0.113.7' });
    await ingest(post(batch(open)), { ip: '203.0.113.7' });
    expect(keys[1]).toBe(keys[0]);
    expect(keys[2]).not.toBe(keys[0]);
    expect(keys[4]).toBe(keys[3]);
  });

  it('derives the same keys on every instance that shares rateLimitSecret', async () => {
    const rateLimitSecret = 's'.repeat(32);
    const one = recordKeys({ rateLimitSecret });
    const two = recordKeys({ rateLimitSecret });
    const other = recordKeys();
    for (const { ingest } of [one, two, other]) {
      await ingest(post(batch(open)), { ip: '203.0.113.7' });
    }
    expect(two.keys[0]).toBe(one.keys[0]);
    expect(other.keys[0]).not.toBe(one.keys[0]);
  });

  it('works with memoryRateLimiter', async () => {
    const { ingest } = setup({ rateLimit: memoryRateLimiter({ perMinute: 60, burst: 2 }) });
    const statuses = [];
    for (let i = 0; i < 3; i++)
      statuses.push((await ingest(post(batch(open)), { ip: '1.1.1.1' })).status);
    expect(statuses).toEqual([202, 202, 429]);
    expect((await ingest(post(batch(open)), { ip: '2.2.2.2' })).status).toBe(202);
  });

  it('skips the default limiter without an IP and logs it once', async () => {
    const { ingest, keys, logger } = recordKeys();
    await ingest(post(batch(open)));
    await ingest(post(batch(open)));
    expect(keys).toEqual([]);
    expect(logger.errors).toHaveLength(1);
  });

  it('still calls a custom rateLimitKey without an IP', async () => {
    const { ingest, keys } = recordKeys({ rateLimitKey: ({ ipHash }) => ipHash ?? 'anonymous' });
    await ingest(post(batch(open)));
    expect(keys).toEqual(['anonymous']);
  });
});

describe('createIngestHandler: daily uniques', () => {
  const ua = { 'user-agent': 'ExampleApp/1.4.0' };

  it('counts each visitor once per day', async () => {
    const { ingest, storage } = setup({ dailyUniques: true });
    await ingest(post(batch(open), ua), { ip: '1.1.1.1' });
    await ingest(post(batch(open, open), ua), { ip: '1.1.1.1' });
    await ingest(post(batch(open), ua), { ip: '2.2.2.2' });
    expect(await storage.dailyUniques({ from: '2026-11-29', to: '2026-11-29' })).toEqual([
      { day: '2026-11-29', count: 2 },
    ]);
    expect(await storage.counts({ from: '2026-11-29', to: '2026-11-29' })).toEqual([{ count: 4 }]);
  });

  it('counts per event with unlinkable hashes', async () => {
    const { ingest, storage } = setup({ dailyUniques: { perEvent: true } });
    const note = { name: 'note_created', hour: '2026-11-29T20', props: { kind: 'text' } };
    await ingest(post(batch(open, note), ua), { ip: '1.1.1.1' });
    await ingest(post(batch(open), ua), { ip: '2.2.2.2' });
    const range = { from: '2026-11-29', to: '2026-11-29' };
    expect(await storage.dailyUniques({ ...range, event: 'note_created' })).toEqual([
      { day: '2026-11-29', count: 1 },
    ]);
    expect(await storage.dailyUniques({ ...range, event: 'app_open' })).toEqual([
      { day: '2026-11-29', count: 2 },
    ]);
    const hashes = [...storage.uniques].map((id) => id.split(':')[2]);
    expect(new Set(hashes).size).toBe(hashes.length);
  });

  it('counts an IPv6 /64 once and IPv4-mapped IPv6 as IPv4', async () => {
    const { ingest, storage } = setup({ dailyUniques: true });
    await ingest(post(batch(open), ua), { ip: '2001:db8:1:2::1' });
    await ingest(post(batch(open), ua), { ip: '2001:db8:1:2:ffff::9' });
    await ingest(post(batch(open), ua), { ip: '2001:db8:1:3::1' });
    await ingest(post(batch(open), ua), { ip: '1.1.1.1' });
    await ingest(post(batch(open), ua), { ip: '::ffff:1.1.1.1' });
    expect(await storage.dailyUniques({ from: '2026-11-29', to: '2026-11-29' })).toEqual([
      { day: '2026-11-29', count: 3 },
    ]);
  });

  it('cuts IPv6 to ipv6Prefix for uniques too', async () => {
    const { ingest, storage } = setup({ dailyUniques: true, ipv6Prefix: 48 });
    await ingest(post(batch(open), ua), { ip: '2001:db8:1:2::1' });
    await ingest(post(batch(open), ua), { ip: '2001:db8:1:3::1' });
    expect(await storage.dailyUniques({ from: '2026-11-29', to: '2026-11-29' })).toEqual([
      { day: '2026-11-29', count: 1 },
    ]);
  });

  it('skips uniques without an IP or without accepted events', async () => {
    const { ingest, storage } = setup({ dailyUniques: true });
    await ingest(post(batch(open), ua));
    await ingest(post(batch({ name: 'nope', hour: '2026-11-29T20' }), ua), { ip: '1.1.1.1' });
    expect(storage.uniques.size).toBe(0);
  });

  it('still counts the visitor when the client retries a failed write', async () => {
    const { storage } = setup();
    let failNext = true;
    const flaky: StorageAdapter = {
      increment: (counters) => {
        if (!failNext) return storage.increment(counters);
        failNext = false;
        return Promise.reject(new Error('down'));
      },
      recordUniques: (records) => storage.recordUniques(records),
      purgeUniquesBefore: (day) => storage.purgeUniquesBefore(day),
    };
    const { ingest } = setup({ storage: flaky, dailyUniques: true });
    expect((await ingest(post(batch(open), ua), { ip: '1.1.1.1' })).status).toBe(500);
    expect((await ingest(post(batch(open), ua), { ip: '1.1.1.1' })).status).toBe(202);
    expect(await storage.dailyUniques({ from: '2026-11-29', to: '2026-11-29' })).toEqual([
      { day: '2026-11-29', count: 1 },
    ]);
  });

  it('answers 202 with the events counted when only the uniques write fails', async () => {
    const { storage } = setup();
    const failing: StorageAdapter = {
      increment: (counters) => storage.increment(counters),
      recordUniques: () => Promise.reject(new Error('down')),
      purgeUniquesBefore: async () => {},
    };
    const { ingest, logger } = setup({ storage: failing, dailyUniques: true });
    expect((await ingest(post(batch(open), ua), { ip: '1.1.1.1' })).status).toBe(202);
    expect(await storage.counts({ from: '2026-11-29', to: '2026-11-29' })).toEqual([{ count: 1 }]);
    expect(logger.errors).toHaveLength(1);
  });

  it('skips a request whose day ends while it waits on storage, without an error, when a request of the new day comes first', async () => {
    const { storage } = setup();
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let entered = () => {};
    const waiting = new Promise<void>((resolve) => {
      entered = resolve;
    });
    let first = true;
    const slow: StorageAdapter = {
      increment: async (counters) => {
        if (first) {
          first = false;
          entered();
          await held;
        }
        await storage.increment(counters);
      },
      recordUniques: (records) => storage.recordUniques(records),
      purgeUniquesBefore: (day) => storage.purgeUniquesBefore(day),
    };
    let now = new Date('2026-11-29T23:59:59Z');
    const { ingest, logger } = setup({ storage: slow, dailyUniques: true, now: () => now });
    const late = ingest(post(batch({ name: 'app_open', hour: '2026-11-29T23' }), ua), {
      ip: '1.1.1.1',
    });
    await waiting;
    now = new Date('2026-11-30T00:00:01Z');
    await ingest(post(batch({ name: 'app_open', hour: '2026-11-30T00' }), ua), { ip: '2.2.2.2' });
    release();
    expect((await late).status).toBe(202);
    expect(logger.errors).toEqual([]);
    expect(await storage.dailyUniques({ from: '2026-11-29', to: '2026-11-30' })).toEqual([
      { day: '2026-11-30', count: 1 },
    ]);
  });

  it('makes no salt for a request whose day ended while it waited, with no other traffic', async () => {
    const { storage } = setup();
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let entered = () => {};
    const waiting = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const slow: StorageAdapter = {
      increment: async (counters) => {
        entered();
        await held;
        await storage.increment(counters);
      },
      recordUniques: (records) => storage.recordUniques(records),
      purgeUniquesBefore: (day) => storage.purgeUniquesBefore(day),
    };
    let now = new Date('2026-11-29T23:59:59.800Z');
    const { ingest, logger } = setup({ storage: slow, dailyUniques: true, now: () => now });
    const late = ingest(post(batch({ name: 'app_open', hour: '2026-11-29T23' }), ua), {
      ip: '1.1.1.1',
    });
    await waiting;
    now = new Date('2026-11-30T00:00:00.300Z');
    release();
    expect((await late).status).toBe(202);
    expect(logger.errors).toEqual([]);
    expect(storage.uniques.size).toBe(0);
    expect(await storage.counts({ from: '2026-11-29', to: '2026-11-29' })).toEqual([{ count: 1 }]);
  });

  it('purges earlier days once a new day starts', async () => {
    let now = NOW;
    const { ingest, storage } = setup({ dailyUniques: true, now: () => now });
    await ingest(post(batch(open), ua), { ip: '1.1.1.1' });
    now = new Date('2026-11-30T00:10:00Z');
    await ingest(post(batch({ name: 'app_open', hour: '2026-11-30T00' }), ua), { ip: '1.1.1.1' });
    await new Promise((r) => setTimeout(r, 0));
    expect([...storage.uniques].every((id) => id.startsWith('2026-11-30'))).toBe(true);
    // The same visitor on a new day is new again: the salt rotated.
    expect(await storage.dailyUniques({ from: '2026-11-29', to: '2026-11-30' })).toEqual([
      { day: '2026-11-29', count: 1 },
      { day: '2026-11-30', count: 1 },
    ]);
  });
});

describe('createIngestHandler: salt in storage', () => {
  const ua = { 'user-agent': 'ExampleApp/1.4.0' };
  const dailyUniques = { salt: 'storage' as const };
  const day = { from: '2026-11-29', to: '2026-11-29' };

  it('counts a visitor once across instances and restarts', async () => {
    const { ingest, storage } = setup({ dailyUniques });
    const other = setup({ storage, dailyUniques });
    await Promise.all([
      ingest(post(batch(open), ua), { ip: '1.1.1.1' }),
      other.ingest(post(batch(open), ua), { ip: '1.1.1.1' }),
    ]);
    const restarted = setup({ storage, dailyUniques });
    await restarted.ingest(post(batch(open), ua), { ip: '1.1.1.1' });
    await restarted.ingest(post(batch(open), ua), { ip: '2.2.2.2' });
    expect(await storage.dailyUniques(day)).toEqual([{ day: '2026-11-29', count: 2 }]);
  });

  it('never asks for a stored salt by default', async () => {
    for (const dailyUniques of [true, {}, { perEvent: true }, { salt: 'memory' as const }]) {
      const { ingest, storage } = setup();
      const dailySalt = vi.spyOn(storage, 'dailySalt');
      const first = setup({ storage, dailyUniques });
      await first.ingest(post(batch(open), ua), { ip: '1.1.1.1' });
      await setup({ storage, dailyUniques }).ingest(post(batch(open), ua), { ip: '1.1.1.1' });
      await ingest(post(batch(open), ua), { ip: '1.1.1.1' });
      expect(dailySalt).not.toHaveBeenCalled();
      // Each instance has a salt of its own.
      expect(await storage.dailyUniques(day)).toEqual([{ day: '2026-11-29', count: 2 }]);
    }
  });

  it('takes a new salt and purges the old one when a new day starts', async () => {
    let now = NOW;
    const { ingest, storage } = setup({ dailyUniques, now: () => now });
    await ingest(post(batch(open), ua), { ip: '1.1.1.1' });
    const old = await storage.dailySalt('2026-11-29', 'unused');
    now = new Date('2026-11-30T00:10:00Z');
    await ingest(post(batch({ name: 'app_open', hour: '2026-11-30T00' }), ua), { ip: '1.1.1.1' });
    await new Promise((r) => setTimeout(r, 0));
    expect(await storage.dailySalt('2026-11-30', 'unused')).not.toBe(old);
    expect(await storage.dailySalt('2026-11-29', 'purged')).toBe('purged');
    expect(await storage.dailyUniques({ from: '2026-11-29', to: '2026-11-30' })).toEqual([
      { day: '2026-11-29', count: 1 },
      { day: '2026-11-30', count: 1 },
    ]);
  });

  it('answers 202 while the salt fails, and counts visitors once it is back', async () => {
    const { storage } = setup();
    vi.spyOn(storage, 'dailySalt').mockRejectedValueOnce(new Error('down'));
    const { ingest, logger } = setup({ storage, dailyUniques });
    expect((await ingest(post(batch(open), ua), { ip: '1.1.1.1' })).status).toBe(202);
    expect(logger.errors).toHaveLength(1);
    expect(storage.uniques.size).toBe(0);
    expect((await ingest(post(batch(open), ua), { ip: '1.1.1.1' })).status).toBe(202);
    expect(await storage.counts(day)).toEqual([{ count: 2 }]);
    expect(await storage.dailyUniques(day)).toEqual([{ day: '2026-11-29', count: 1 }]);
  });
});
