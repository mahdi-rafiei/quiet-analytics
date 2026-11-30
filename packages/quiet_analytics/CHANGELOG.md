## 0.1.0

- Initial release of the Dart client for wire protocol v1.
- Event allowlist and prop validation matching `protocol/batch.v1.schema.json`.
- UTC hour bucketing on the client; no exact timestamps.
- In-memory batching (30 s or 20 events), body-size aware splitting under 32 KB.
- One send at a time; a flush sends what was queued when it started.
- Network errors, timeouts, 401, 429 and 5xx keep the events and back off the
  scheduled flush exponentially, with jitter, up to 32 flush intervals (the
  interval is at least 1 s); an explicit `flush()` still tries once. Other
  3xx and 4xx drop the batch.
- Redirects are never followed, so a POST can't turn into a GET that seems
  to deliver; in a browser, a redirect fails the request instead.
- Events the server rejects inside a 2xx (its `rejected` count) are reported
  to `onError`.
- Timeouts on both the App Check token and the request, so neither can stall
  delivery or `dispose()`. A request that times out is aborted.
- Bounded queue (200 events, oldest dropped first).
- App Check token through a callback; no Firebase or Flutter dependency.
- Opt-out via `enabled`, which also aborts a request or a wait for the App
  Check token in flight; `onError` reporting, `flush()` and `dispose()`.
- `appVersion` is sent as `MAJOR.MINOR.PATCH` with any `-pre` or `+build`
  suffix stripped; one that is still invalid is reported and left out
  instead of thrown.
- String props are limited to 128 Unicode code points, as the protocol counts
  them.
