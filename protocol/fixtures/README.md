# Fixtures

Every file in `valid/` passes `batch.v1.schema.json`; every file in `invalid/`
fails it. Both packages run their tests against these files, so the client and
the server agree on the wire format.

The server sorts an invalid batch into one of two outcomes: a bad envelope
(`v`, `appVersion`, `events` itself) is a `400`; an event that doesn't match
is counted in `rejected` of a `202`. Either way, nothing from it is stored.

Two rules are easy to get wrong in a client:

- `appVersion` is `MAJOR.MINOR.PATCH` with numbers only, e.g. `1.4.0`. Strip
  any `+build` or `-pre` suffix before sending.
- String lengths count Unicode code points, so an emoji counts once.
