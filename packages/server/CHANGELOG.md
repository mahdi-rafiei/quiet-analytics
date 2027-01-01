# Changelog

All notable changes to the `quiet-analytics` npm package. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the package uses
[semantic versioning](https://semver.org/).

## [0.2.0] - 2027-01-01

### Added

- `dailyUniques: { salt: 'storage' }`: shares the day's random salt between instances and restarts through the storage, so a visitor counts once a day. The default stays `'memory'`, where the salt is never written. A stored salt can outlive its day in replication logs and backups; read [Salt in storage](https://github.com/mahdi-rafiei/quiet-analytics/blob/master/packages/server/README.md#salt-in-storage) before turning it on.
- `StorageAdapter.dailySalt`: optional; creates the salt of a day atomically and returns the stored one. `createMemoryStorage` has it too.
- `quiet-analytics/mongodb`: `collections.salts`, with a TTL index from `ensureIndexes`. `purgeUniquesBefore` then also deletes the salts of earlier days.

## [0.1.0] - 2026-11-30

### Added

- `createIngestHandler`: Web-standard `(Request) => Promise<Response>` for wire protocol v1.
- `defineEvents`: per-app allowlist with enum strings, bucketed numbers and booleans, each event and prop with an optional `label` and `description`; enums also take `{ type: 'enum', values }`, which can carry them.
- `acceptAppVersion`: the app's allowlist of versions stored with the counters; none by default.
- Optional guards: `firebaseAppCheckVerifier` and `memoryRateLimiter`, each replaceable or turned off with `false`.
- Rate limiting keyed by an HMAC of the client address (IPv6 cut to `ipv6Prefix`, default /64) and the UTC day, under `rateLimitSecret` so instances can share a limiter store.
- Optional daily uniques, one per client address (IPv6 cut to `ipv6Prefix`) and `User-Agent`, salted with a random daily salt that is kept only in process memory and forgotten when its day ends.
- `createMemoryStorage` for tests, with the read helpers.
- `quiet-analytics/mongodb`: `createMongoStorage` with required collection names and the read helpers. Needs MongoDB 4.2+.
- `quiet-analytics/node`: `toNodeListener` for `node:http` and Express.
- `eventCatalog`: every declared event with its text, props, enum values, bucket edges and stored values, for admin pickers.
- `suppressSmallCells`: hides counts below a threshold per day, in one folded row per day, or folds the whole day when the hidden rows' sum would be small or would give them back.
- `where` on `counts`: only counters whose props equal one of the listed values, in the memory and MongoDB readers alike.

[0.2.0]: https://github.com/mahdi-rafiei/quiet-analytics/releases/tag/quiet-analytics-v0.2.0
[0.1.0]: https://github.com/mahdi-rafiei/quiet-analytics/releases/tag/quiet-analytics-v0.1.0
