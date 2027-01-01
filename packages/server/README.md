# quiet-analytics (server)

Privacy-first analytics ingest for apps. It stores **counters**: events per
hour and, with daily uniques on, visitors per day plus that day's salted
hashes. The documents hold no device IDs, no user IDs, no IP addresses and no
exact timestamps; the database's replication log and backups keep more, see
[Database logs and backups](#database-logs-and-backups). Pair it with the Dart
client [`quiet_analytics`](../quiet_analytics).

- One Web-standard handler, `(Request) => Promise<Response>`, for Bun, Deno,
  Hono and Node 22+ (plus an adapter for `node:http` and Express).
- A per-app event allowlist with schema checks on the server.
- Optional, replaceable guards: Firebase App Check and rate limiting.
- Optional approximate daily uniques, from a random daily salt that by default
  exists only in process memory and is forgotten at UTC midnight. Several
  instances can [share it through the storage](#salt-in-storage) instead.
- A database-agnostic core with a ready MongoDB adapter, and read-only helpers
  for admin dashboards.

```sh
npm install quiet-analytics
```

## Ingest

```ts
import {
  createIngestHandler,
  defineEvents,
  firebaseAppCheckVerifier,
  memoryRateLimiter,
} from 'quiet-analytics';
import { createMongoStorage } from 'quiet-analytics/mongodb';

const events = defineEvents({
  app_open: {},
  note_created: { props: { kind: ['audio', 'text'] } },
  session_length: { props: { seconds: { type: 'number', buckets: [10, 60, 300, 1800] } } },
  paywall_shown: { props: { trial: { type: 'boolean' } } },
});

const storage = createMongoStorage({
  db: mongoose.connection.db, // or a driver Db
  collections: { counters: 'analytics_counters', uniques: 'analytics_uniques' },
});
await storage.ensureIndexes();

const ingest = createIngestHandler({
  events,
  storage,
  appCheck: firebaseAppCheckVerifier({
    projectNumber: process.env.FIREBASE_PROJECT_NUMBER!,
    appIds: ['1:123456789:android:abc', '1:123456789:ios:def'],
  }),
  rateLimit: memoryRateLimiter({ perMinute: 60, burst: 20 }),
  dailyUniques: true,
});

Bun.serve({
  fetch(req, server) {
    if (new URL(req.url).pathname === '/v1/events') {
      return ingest(req, { ip: server.requestIP(req)?.address });
    }
    return app(req);
  },
});
```

On Node, wrap it: `createServer(toNodeListener(ingest))` or
`app.post('/v1/events', toNodeListener(ingest))`, with `toNodeListener` from
`quiet-analytics/node`. Mount the route before any JSON body parser such as
`express.json()`: the handler reads the body itself, with its own size limit,
and if a parser already read it the adapter passes a clear error to `next`.

The handler needs the client address. `toNodeListener` passes the socket
address, which behind a reverse proxy or load balancer is the proxy's: set
`trustProxyHeader` (and `proxyHops`) there, or every client shares one rate
limit and one daily unique. On Bun, Deno or Hono pass `{ ip }` yourself, as
above. A request with no known address skips the IP rate limit and daily
uniques, and the first one logs an error.

### What a request goes through

| Step | Rejects with |
| --- | --- |
| `POST` with `Content-Type: application/json` | `405`, `415` |
| Declared body size, at most 32 KB | `413` |
| App Check token in `X-Firebase-AppCheck` | `401` (`503` only if Firebase's keys can't be fetched or used) |
| Rate limit | `429` (`503` if the limiter throws) |
| JSON and envelope (`v`, `appVersion`, 1-50 `events`) | `400`, `413` |
| Each event: wire shape, allowlist, props, hour no older than 72 h and at most 1 h ahead | counted in `rejected` |

A valid envelope gets `202 {"accepted": n, "rejected": m}`. A storage failure
is a `500`, which the client retries.

### Options

| Option | Default | |
| --- | --- | --- |
| `events` | required | From `defineEvents`. |
| `storage` | required | Any `StorageAdapter`. |
| `appCheck` | required | A verifier `(token) => Promise<boolean>`, or `false`. |
| `rateLimit` | required | Any `{ consume(key) }`, or `false`. |
| `acceptAppVersion` | none stored | `(version) => boolean`; see below. |
| `rateLimitKey` | `ctx.ipHash` | `(ctx) => string`, with `ctx.ipHash` and `ctx.request`. |
| `rateLimitSecret` | random per process | Key of `ipHash`, at least 32 characters. Share it between instances that share a limiter store. |
| `ipv6Prefix` | `64` | IPv6 addresses are rate-limited, and counted as daily uniques, per prefix of this length. |
| `appCheckHeader` | `x-firebase-appcheck` | |
| `trustProxyHeader` | none | e.g. `x-forwarded-for`, `cf-connecting-ip`. Only behind your own proxy. A port on the entry (`203.0.113.7:40001`, `[2001:db8::1]:443`) is dropped; an entry that isn't an IP address gives no IP. |
| `proxyHops` | `1` | Trusted proxies appending to a list header; read from the right. A header with fewer entries gives no IP. |
| `dailyUniques` | off | `true`, or an object: `perEvent: true` also counts per event; `salt: 'storage'` shares the day's salt between instances (default `'memory'`), see [Salt in storage](#salt-in-storage). |
| `logger`, `onError` | `console` | Nothing logged ever holds an IP or a token. |

The client may send `appVersion` (`MAJOR.MINOR.PATCH`). It is stored only
when `acceptAppVersion` returns `true` for it; otherwise the events are counted
without a version. List your released versions, e.g.
`acceptAppVersion: (v) => RELEASED.has(v)`: a check that accepts any
well-formed version lets a modified client use the field as a device ID and
create a new counter per request.

`appCheck` and `rateLimit` have no default, so a guard is never off by
accident. Setting one to `false` logs a warning once. An app that already runs
its own App Check or rate-limit middleware sets both to `false`.

The default rate-limit key, `ipHash`, is an HMAC of the client address and
the UTC day under `rateLimitSecret`, so limits start over at UTC midnight and
a stored key can't follow anyone across days. IPv6 addresses are cut to their /64 first,
because one subscriber can pick a new address from its /64 for every request;
IPv4-mapped IPv6 counts as IPv4.

Any `RateLimiter` fits, e.g. `rate-limiter-flexible` with a shared store. Give
every instance the same `rateLimitSecret`, or each one derives its own keys and
the limit multiplies by the number of instances:

```ts
import { RateLimiterMongo, RateLimiterRes } from 'rate-limiter-flexible';

const limiter = new RateLimiterMongo({ storeClient: mongoose.connection, points: 60, duration: 60 });
const ingest = createIngestHandler({
  // ...
  rateLimitSecret: process.env.ANALYTICS_RATE_LIMIT_SECRET!, // same on every instance
  rateLimit: {
    consume: (key) =>
      limiter.consume(key).then(
        () => true,
        (rejection) => {
          if (rejection instanceof RateLimiterRes) return false; // over the limit: 429
          throw rejection; // the store failed: 503
        },
      ),
  },
});
```

## Events and props

`defineEvents` throws at startup on a bad definition. Names are snake_case,
up to 64 characters, with up to 8 props per event.

| Spec | Accepts | Stored as |
| --- | --- | --- |
| `['audio', 'text']`, or `{ type: 'enum', values: ['audio', 'text'] }` | one of these strings (1-128 characters each) | the string |
| `{ type: 'number', buckets: [10, 60, 300] }` | any finite number | its range: `<10`, `10-60`, `60-300`, `300+` |
| `{ type: 'boolean' }` | `true` or `false` | the boolean |

An event with an unknown name, an unknown prop or a wrong value is rejected
whole. Props are optional; a missing prop is just absent from the counter.

Events and object prop specs may carry an optional `label` and
`description`, for admin pickers (see [Event catalog](#event-catalog)). They
are never sent or stored, and can be in any language:

```ts
const playerEvents = defineEvents({
  playback_started: {
    label: 'Wiedergabe gestartet',
    description: 'Wenn eine Wiedergabe beginnt.', // when it fires
    props: { source: { type: 'enum', values: ['feed', 'search'], label: 'Quelle' } },
  },
  playback_paused: {
    props: {
      seconds: { type: 'number', buckets: [10, 60] },
      offline: { type: 'boolean' },
    },
  },
});
```

## What is stored

Counters, one per `(day, hour, event, props, appVersion)`:

```json
{ "_id": "…", "day": "2026-11-29", "hour": 20, "event": "note_created", "props": { "kind": "audio" }, "appVersion": "1.4.0", "count": 412 }
```

With daily uniques on, also `{ day, event: "$unique", props: {}, count }`
(and `props: { event }` per event), plus that day's hashes:
`HMAC(daySalt, scope + address + userAgent)`, where the address is the IP
with IPv6 cut to `ipv6Prefix`. See [Daily uniques](#daily-uniques).

The IP is read once per request (from the socket, or the trusted header), used
for the rate-limit key and the unique hash, and dropped.

### Daily uniques

This describes the default, `salt: 'memory'`. What changes with
`salt: 'storage'` is in [Salt in storage](#salt-in-storage).

- **Salt.** Each handler makes one random salt per UTC day and keeps it in
  process memory only. It is never written anywhere: not to the database, a
  file or a log. When the day ends it is forgotten, even without traffic, and
  a restart forgets it too. (Like any process memory, it can reach disk
  through swap or a core dump; turn those off for the ingest service if that
  matters to you.)
- **The guarantee.** Once a day's salt is forgotten, nobody can recompute
  that day's hashes from an IP address, so the stored hashes (in the
  collection, the oplog, or any backup) can't be reversed or linked to other
  days. (The oplog still ties each hash to its request's events and write
  time; see [Database logs and backups](#database-logs-and-backups).) While
  the day lasts, whoever can read both the process memory and
  the hashes could; see [Access](#access). This is why memory is the
  default: a salt kept in a database can outlive its day in the replica
  set's oplog, in change streams and in backups.
- **Several instances.** Each instance has its own salt, so a visitor whose
  requests reach *k* instances in a day counts up to *k* times. A restart
  makes a new salt too, so a visitor seen both before and after it counts
  twice that day. With one instance, or a load balancer that keeps a client
  on one instance (affinity by client IP), a visitor counts once a day
  between restarts. The guarantee above holds for every instance alike. If
  you need one count across instances and restarts, see
  [Salt in storage](#salt-in-storage).
- **Hashes.** Each scope (`$all`, and each event with `perEvent`) hashes
  separately, so the hashes of one visitor can't be matched by value. They
  can still be grouped by when they were written: the records of one request
  are written together, so they sit together in the collection's storage
  order and share a write time in the oplog (see
  [Database logs and backups](#database-logs-and-backups)). The documents
  carry no write time; every record of a day has the same `expireAt`, the end
  of that day. Hashes of earlier days are also purged when a new day starts.
- **Day.** A visitor counts on the UTC day the server receives the batch,
  not the day of its events. No salt is ever made for a day that is over, so
  a request still writing its counters when that day ends isn't counted as
  a unique; this is not reported as an error.
- **Best effort.** Event counters are written first. If the uniques write
  fails afterwards, the request still answers `202` and the error goes to
  `onError`, so a retry never counts events twice; that visitor is missed.
- **Approximate.** Shared networks merge people, and network changes split
  them. The address is cut like the default rate-limit key's (IPv6
  to `ipv6Prefix`, /64 by default; IPv4-mapped IPv6 as IPv4), so new addresses from one /64 with the
  same `User-Agent` count once.
- **Can be inflated.** The `User-Agent` header is set by the client, so a
  sender that changes it on every request counts as a new visitor each
  time; so does one that rotates IPv4 addresses or IPv6 prefixes. The rate
  limit is the only bound (with `perMinute: 60`, about 86 400 a day per
  rate-limit key). App Check makes this harder but not impossible. Treat
  daily uniques as a trend, not as a figure an attacker can't move.

### Salt in storage

With several instances, workers or frequent deploys, the default counts one
visitor many times. `salt: 'storage'` keeps the day's salt in the storage, so
every instance hashes a visitor alike and a restart changes nothing:

```ts
const storage = createMongoStorage({
  db,
  collections: {
    counters: 'analytics_counters',
    uniques: 'analytics_uniques',
    salts: 'analytics_salts',
  },
});
await storage.ensureIndexes(); // also creates the TTL index that deletes the salts

const ingest = createIngestHandler({
  // ...
  storage,
  dailyUniques: { salt: 'storage' },
});
```

The first instance that needs a day's salt creates it, and all others get that
one. It is still random, and there is still one per UTC day. It is deleted when
the day ends: by the TTL index, usually within a minute or so, and by the
purge when an instance counts its first visitor of a new day. If the salt can't
be read, or takes more than 5 seconds, the events still count, the error goes
to `onError`, and the next request tries again.

**What you give up.** The guarantee above no longer holds by itself:

- **During the day**, whoever can read the database has the salt and the
  hashes together, and can brute-force the hashes back to client addresses.
  With the default they would also need the memory of the running process.
- **After the day**, deleting the salt deletes only the live document. The
  replication log (the oplog in MongoDB) keeps the insert until it rolls over,
  whoever consumed a change stream may have kept it, and a backup taken during
  the day keeps it as long as the backup exists. Anyone with such a copy and
  that day's hashes can still reverse them, and with the oplog tie them to
  their requests' events.
- **In the database's own logs.** The write that creates the salt carries it in
  plain text. If that write is slow, the `mongod` log records it (by default
  every operation over 100 ms), and with the profiler on `system.profile` can
  too. Both can keep it long after the day.

So the promise becomes "that day's hashes can't be reversed once every copy of
the salt is gone", and you have to make it true:

- Keep **both** the salts and the uniques collection out of every backup. A
  dump can leave out collections (`mongodump --excludeCollection`, but not a
  full dump with `--oplog`). Snapshots and continuous backups usually cover the
  whole cluster; then move these two collections, and only these, to a cluster
  that isn't backed up (see below), or accept that the backups hold the salt
  for as long as you keep them. Losing either collection costs at most one
  day's accuracy; the counters are permanent, so leave them where they are
  backed up.
- Keep the oplog window short, and follow the rest of
  [Database logs and backups](#database-logs-and-backups).
- Keep the `mongod` log only briefly and restrict who can read it, or turn on
  log redaction (`security.redactClientLogData`, MongoDB Enterprise). Leave the
  profiler off on this database: redaction doesn't cover `system.profile`.
- Let only the ingest service read the salts collection (see
  [Access](#access)).
- Say in your privacy policy what you do, not what the default does.

`db` needs only a `collection(name)` method, so a small object can send the two
collections to another cluster and leave the counters where they are:

```ts
const storage = createMongoStorage({
  db: {
    collection: (name: string) =>
      (name === 'analytics_counters' ? mainDb : notBackedUpDb).collection(name),
  },
  collections: {
    counters: 'analytics_counters',
    uniques: 'analytics_uniques',
    salts: 'analytics_salts',
  },
});
```

If you can't do that, stay with the default and read daily uniques as a
trend, or send each client to one instance.

Keep the clocks in sync. An instance whose clock runs ahead starts the new day
early, and its purge deletes the hashes and the salt of the day that the others
are still in. A visitor seen again in that window then counts twice, on every
instance, because the hash is gone. (The hashes go with the default salt too.)
The others keep the salt they have cached, but one that starts in that window
makes another, so its visitors count again as well.

### Database logs and backups

The documents carry no write time, but MongoDB's oplog does. Each write of a
request goes into it with its time to the millisecond, one right after
another in the order the handler makes them: the request's counter upserts
(each with the counter's new `count`, so the increment can be worked out),
then, with daily uniques on, its new unique records in one batch, then the
`$unique` counters. Change streams show the same entries, and continuous
(point-in-time) backups keep the oplog for their whole restore window.

So whoever can read the oplog, a change stream or such a backup gets a log of
each request: when it was handled, to the millisecond; the events, props and
`appVersion` it carried, and how many of each; and its new unique hashes,
tied to those events. The `perEvent` hashes of one request can be grouped by
their shared write time even though their values differ. This log holds no
IP address and no ID that lasts beyond the day. Once the day's salt is
forgotten its hashes can't be reversed; during the day, someone who also has
the salt could brute-force a hash back to an address and tie that address to
its request's events. With `salt: 'storage'` the salt itself is in this log and
in these backups, so that stays possible until they are gone too: see
[Salt in storage](#salt-in-storage).

To keep this short-lived:

- Keep the oplog as small as replication allows, so its window is short.
  MongoDB sizes it in bytes; `oplogMinRetentionHours` only sets a minimum.
- Keep these collections out of continuous backups, e.g. on a cluster
  without point-in-time restore, or keep the restore window short.
- Give no application or admin user read access to the `local` database,
  and allow change streams only where needed (see [Access](#access)).
- With slow-operation logging or the profiler on, the database log and
  `system.profile` can also hold the written keys and, with
  `salt: 'storage'`, the day's salt in plain text. Keep the log only briefly or
  redacted, and the profiler off.

## Storage

The core knows only this interface; each database gets its own entry point.

```ts
interface StorageAdapter {
  increment(counters: CounterIncrement[]): Promise<void>;
  recordUniques?(records: UniqueRecord[]): Promise<UniqueRecord[]>; // returns the new ones
  purgeUniquesBefore?(day: string): Promise<void>; // the salts of earlier days too
  dailySalt?(day: string, candidate: string): Promise<string>; // for salt: 'storage'
}
```

`dailySalt` stores `candidate` if the day has no salt yet and returns the
stored one. It must be atomic, so parallel instances all get the same salt, and
the storage must delete the salt when its day ends.

`createMemoryStorage()` keeps everything in memory, for tests. Both built-in
adapters also implement `AnalyticsReader` (see [Reading](#reading-for-admin-apis));
a custom one should too. Daily uniques are counters with
`event: UNIQUE_EVENT` (`"$unique"`), which readers leave out of `counts` and
`events`.

### MongoDB

`quiet-analytics/mongodb` takes the app's existing connection and imports
nothing from the `mongodb` package, so it never clashes with the app's or
Mongoose's driver version.

```ts
const storage = createMongoStorage({
  db: mongoose.connection.db,
  collections: {
    counters: 'analytics_counters', // required
    uniques: 'analytics_uniques',   // required when dailyUniques is on
    // salts: 'analytics_salts',    // only for dailyUniques: { salt: 'storage' }
  },
});
await storage.ensureIndexes(); // idempotent
```

Collection names have no defaults: a missing or empty one throws at startup,
and so does `dailyUniques: true` without `collections.uniques`, or
`salt: 'storage'` without `collections.salts`. `salts` needs `uniques` and a
name of its own.

| Collection | Document | Index |
| --- | --- | --- |
| counters | `{ _id, day, hour?, event, props, appVersion?, count }` | `{ day: 1, event: 1 }` |
| uniques | `{ _id: "day:scope:hash", day, expireAt }` | TTL on `expireAt` |
| salts | `{ _id: day, salt, expireAt }` | TTL on `expireAt` |

`expireAt` is the end of the document's UTC day. MongoDB 4.2 or later is
required.

### Access

Only the ingest service needs the uniques and salts collections. Give a
dashboard or admin database user access to the counters collection only, which
takes a custom role: the built-in `read` role covers every collection in its
database, the uniques and salts collections included, and allows `find` and
change streams on all of them. A change stream on the counters shows every
request's counter writes as they happen (see
[Database logs and backups](#database-logs-and-backups)). Grant only the
`find` action on the counters collection, or keep the other collections in
another database the dashboard user has no role on.

Today's unique hashes can be brute-forced back to client addresses (IPv4,
or the IPv6 prefix) by anyone who has both the hashes and today's salt:
IPv4 has 2^32 values and app user agents carry little entropy. By default the
salt is only in the ingest process's memory, so that takes access to the
running process; with [`salt: 'storage'`](#salt-in-storage), read access to the
database is enough. The hashes are also in the oplog and in backups, next to
the write time and events of their request; once the salt is forgotten they
can't be reversed there either (with `salt: 'storage'`: once no log or backup
holds the salt).

The rate-limit keys work the same way under `rateLimitSecret`. The default,
`memoryRateLimiter` with a random secret per process, keeps both in memory.
A shared limiter store with a shared secret, as in the example above, keeps
keys in that store (and its oplog and backups) for as long as the limiter
does, and anyone who also has the secret could brute-force them back to IP
addresses. Keep the secret only in the ingest service's environment;
changing it starts every limit over.

## Reading, for admin APIs

Read through the storage's read helpers (`counts`, `dailyUniques`, `events`)
instead of querying the collections, so a storage change in the package can't
silently break a dashboard. An admin service can create its own storage with
only `collections.counters`, on a database user that can only read that
collection; see [Access](#access).

```ts
const reader = createMongoStorage({ db, collections: { counters: 'analytics_counters' } });

await reader.counts({ from: '2026-11-01', to: '2026-11-29', event: 'note_created', groupBy: ['day', 'props.kind'] });
// [{ day: '2026-11-01', 'props.kind': 'audio', count: 412 }, ...]
await reader.dailyUniques({ from: '2026-11-01', to: '2026-11-29' });                        // app-wide
await reader.dailyUniques({ from: '2026-11-01', to: '2026-11-29', event: 'note_created' }); // per event
await reader.events({ from: '2026-11-01', to: '2026-11-29' }); // [{ event, count }], largest first
```

Days are inclusive `YYYY-MM-DD` in UTC. `groupBy` takes `day`, `hour`,
`event`, `appVersion` and `props.<name>`; a missing value groups as `null`.

`where` counts only the counters whose props match: each listed
`props.<name>` must equal one of its values, and every listed prop must
match. Values are what props are stored as: strings (a number prop's range,
e.g. `'60-300'`) or booleans, compared by type, so `'true'` doesn't match
`true`. Anything else, an empty list, or a field other than `props.<name>`
throws, like a bad `groupBy`. In MongoDB the filter is part of the same
`$match` as the day range, so the `{ day: 1, event: 1 }` index still narrows
the scan; the props themselves are not indexed.

```ts
await reader.counts({
  from: '2026-11-01',
  to: '2026-11-29',
  event: 'session_length',
  groupBy: ['day'],
  where: { 'props.seconds': ['300-1800', '1800+'] }, // sessions of 5 minutes or more
});
```

### Event catalog

`eventCatalog(events)` lists what `defineEvents` declared, in declaration
order, as plain JSON for an admin API's pickers. Each prop's `values` are
every value it can be stored as, which is what `groupBy` rows show and
`where` takes. For `playerEvents` above:

```ts
eventCatalog(playerEvents);
// [{ name: 'playback_started', label: 'Wiedergabe gestartet', description: 'Wenn eine Wiedergabe beginnt.',
//    props: [{ name: 'source', label: 'Quelle', type: 'enum', values: ['feed', 'search'] }] },
//  { name: 'playback_paused',
//    props: [{ name: 'seconds', type: 'number', buckets: [10, 60], values: ['<10', '10-60', '60+'] },
//            { name: 'offline', type: 'boolean', values: [false, true] }] }]
```

`label` and `description` appear only when the app set them.

### Small cells

`suppressSmallCells(rows, { threshold, other })` hides small counts before
they leave the admin API, so every page that shows the same data hides the
same cells. It takes every row of one read grouped by `day` (`counts` with
`day` in `groupBy`, or `dailyUniques`) and decides each day from that day's
counts alone, whatever the row order. On a day with rows below `threshold`:

- If those rows add up to at least `threshold`, and not to a sum that fixes
  them (every one at 1, or every one at `threshold - 1`), the day shows its
  other rows and one folded row with their sum.
- Otherwise the whole day folds into one row with the day's total, and its
  `count` is `null` if the total is below `threshold`. So a single rare
  value on a day (one small row, such as a stray `null` from an old app
  version) hides that day's whole breakdown, however large its other rows.

The folded row has `folded: true` and `other` in every group field. `other`
is only a display value (default `'$other'`, so a UI can show its own
label): find the row by `folded`, and pick an `other` that no field can hold.

**Never show or compute how many rows were folded**, e.g. as the day's input
rows minus its shown rows. With that number *k*, a folded sum *S* pins every
hidden row to between `max(1, S - (k - 1) * (threshold - 1))` and
`min(threshold - 1, S - k + 1)`: five rows folded into 6 at threshold 5 must
be four 1s and a 2. The helper doesn't return it for that reason. A card may
say that rare rows were folded, not how many.

```ts
const rows = await reader.counts({ from, to, event: 'playback_started', groupBy: ['day', 'props.source'] });
const shown = suppressSmallCells(rows, { threshold: 5 }); // 10 for a sensitive metric
// [{ day: '2026-11-01', 'props.source': 'feed', count: 412 },
//  { day: '2026-11-01', 'props.source': '$other', count: 6, folded: true }, ...]
```

`threshold` is required, an integer of at least 3; keep one value per
metric in one place. Sum weeks or months from the shown day rows, after
suppression, and treat `null` as hidden. Summed daily uniques are
visitor-days, not the visitors of the week or month.

**What it guarantees**, for the result of one call, per day:

- Every count shown, a folded row's included, is at least `threshold`.
- The shown counts add up to the day's true total, or the day shows only a
  folded row with `null`. So day totals, sums over any days, and the
  difference between two ranges are all sums of shown counts.
- No hidden row's count follows from the result, even with the list of
  every possible value (from `eventCatalog`): each hidden row could have had
  at least one other count, or not have occurred.

It still narrows hidden rows. Next to shown rows, a folded sum *S* over the
*h* possible values missing from the day puts each of them between
`max(0, S - (h - 1) * (threshold - 1))` and `threshold - 1`, 0 meaning it
didn't occur. A sum near `h * (threshold - 1)` leaves each just below the
threshold: at threshold 5, `[a 5, $other 11]` over the values `a` to `d`
means `b`, `c` and `d` are each 3 or 4. A whole-day fold shows only the
day's total, or that it is below `threshold`.

Count *h* over everything a row's group can hold: the catalog's values plus
`null` for a prop that isn't always sent, and every combination of values
when the rows are grouped by two fields.

**What it doesn't**:

- It counts events, not people. A cell of 5 can be one person who did it
  five times; daily uniques are the closest thing to people, per day.
- It can't see other reads. Any number shown next to the result that was
  not derived from it can be subtracted from it: the totals of `events` or of
  `counts` without `day`, the same data broken down another way (a chart by
  one prop next to one by two, or by `appVersion`), the same breakdown
  with or without `event` (all events grouped by `event` fold differently
  from one event alone), or with another `where`. Read one event per call, so
  every view of an event's cells folds the same way per day; derive every
  number a page shows, and its CSV export, from suppressed rows; and treat
  views of the same data with different breakdowns or filters as able to
  reveal each other's hidden cells.
- What someone already knows about a day can pin a hidden row, e.g. which
  values occurred at all, or the counts of the other hidden rows.
- It shows that a day had small rows, and which values are missing from it.
- Small cells are a convention against casual re-identification, not a
  formal guarantee like differential privacy: someone who can run many
  queries with different breakdowns, filters or ranges can still narrow
  hidden cells down. Rows dropped or capped before the call aren't part of
  its totals, so cap rows after suppressing, not before.

## Development

```sh
npm install
npm run typecheck && npm run lint && npm test   # Node
bun test                                        # Bun
```

The MongoDB tests start an in-memory `mongod` through `mongodb-memory-server`
(set `MONGOMS_SYSTEM_BINARY` to use a local `mongod`), or use `MONGODB_URI`
when it is set. Every adapter runs the same conformance
suite in `test/storage-conformance.ts`. The protocol tests check every fixture
in `../../protocol/fixtures` against both the JSON Schema and the server.

## License

[MIT](LICENSE)
