# quiet-analytics

Consent-free, privacy-first product analytics for mobile apps.

`quiet-analytics` counts what happens in your app without identifying anyone who uses it. The client never stores or reads a device ID or device details. The server drops IP addresses after the request and stores only aggregate counters.

| Package | Registry | Path |
| --- | --- | --- |
| Dart / Flutter client | [`quiet_analytics`](https://pub.dev/packages/quiet_analytics) on pub.dev | [`packages/quiet_analytics`](packages/quiet_analytics) |
| Node / Bun ingest server | [`quiet-analytics`](https://www.npmjs.com/package/quiet-analytics) on npm | [`packages/server`](packages/server) |
| Wire protocol | JSON Schema and fixtures | [`protocol`](protocol) |

> **Status:** early development. The API may change before 1.0.

## How it works

1. The app calls `track('note_created', {'kind': 'audio'})`. Only event names on the app's allowlist leave the device.
2. Events are batched in memory, stamped with the UTC hour only, and sent with a Firebase App Check token.
3. The ingest route checks the token and the rate limit, then validates every event against the app's schema. It drops the IP address after the request.
4. Only counters are stored, such as `{ day, hour, event, props, count }`. Approximate daily uniques are optional and use a salt that rotates daily and is then discarded.

Read [docs/privacy.md](docs/privacy.md) for the full privacy model and [docs/protocol.md](docs/protocol.md) for the wire format.

## Storage

The server core depends on no database. Storage is a small `StorageAdapter` interface. A ready-to-use MongoDB adapter ships at `quiet-analytics/mongodb`, and other databases can be added as further entry points.

## Contributing

This repository uses git-flow branching and conventional commit messages. See [CONTRIBUTING.md](CONTRIBUTING.md).

## License

[MIT](LICENSE)
