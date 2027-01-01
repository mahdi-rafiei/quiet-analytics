# quiet_analytics

Privacy-first product analytics for Dart and Flutter. It counts what happens in
your app without knowing who, or on what device, it happened.

- **Allowlisted events only.** `track` drops any name you did not declare, so a
  typo or an ad-hoc event never leaves the device.
- **No device identifier, no device details.** The package never reads or
  stores an ID, the platform, model, OS, locale or time zone, and writes
  nothing to disk.
- **Hour buckets, not timestamps.** Each event carries only its UTC hour
  (`2026-11-29T20`), so event sequences can't fingerprint a person.
- **Low-cardinality props.** At most 8 per event; values are `String` (up to
  128 code points), `num` or `bool`. Event and prop names are `snake_case`
  (`^[a-z][a-z0-9_]{0,63}$`).
- **Pure Dart.** Two small dependencies (`http` and `clock`). Works in
  Flutter, but has no Flutter or Firebase dependency; the App Check token
  comes in through a callback.

It speaks wire protocol v1 and pairs with the
[`quiet-analytics`](https://www.npmjs.com/package/quiet-analytics) server
middleware, which stores counters only (plus that day's salted hashes, if
daily uniques are on).

## Install

```sh
dart pub add quiet_analytics
```

## Use

```dart
import 'package:firebase_app_check/firebase_app_check.dart';
import 'package:quiet_analytics/quiet_analytics.dart';

final analytics = QuietAnalytics(
  endpoint: Uri.parse('https://api.example.com/v1/events'),
  allowedEvents: {'app_open', 'note_created', 'paywall_shown'},
  tokenProvider: () => FirebaseAppCheck.instance.getToken(),
  appVersion: '1.4.0', // optional, explicit
);

analytics.track('note_created', {'kind': 'audio'});
await analytics.flush();   // e.g. on AppLifecycleState.paused
analytics.enabled = false; // user opt-out; the app persists the choice itself
await analytics.dispose();
```

In Flutter, flush when the app goes to the background:

```dart
class _AppState extends State<App> with WidgetsBindingObserver {
  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    if (state == AppLifecycleState.paused) analytics.flush();
  }
}
```

## Behaviour

| | Default | Option |
|---|---|---|
| Flush | 30 s after the first queued event, or at 20 events unless backing off | `flushInterval` (at least 1 s), `maxBatchSize` (1-50) |
| Request size | Each request takes as many events as fit in 32 KB | |
| Queue | 200 events in memory, oldest dropped first | `maxQueueSize` (at least `maxBatchSize`) |
| Failures | Network errors, timeouts (15 s for the token, 15 s for the request, which is then aborted), 401 (App Check not ready or token expired), 429 and 5xx keep the events; the scheduled flush backs off with jitter, doubling up to 32 × `flushInterval` (16 min by default), until a send succeeds. An explicit `flush()` doesn't wait: each call during an outage costs one request | `flushInterval` |
| Other 3xx and 4xx | Batch dropped and reported. Redirects are never followed; in a browser, a redirect fails the request like a network error, so the events stay queued | |
| 2xx with `rejected` > 0 | Count reported (props outside the server's schema, or clock skew) | |
| Opt-out | `enabled = false` drops the queue and aborts a request or a wait for the App Check token in flight; nothing tracked before it is sent or queued again, even after opting back in | `enabled:` in the constructor |

Nothing is persisted, so events still queued when the process is killed are
lost. That is the accepted trade-off for writing nothing to the device.

Aborting can't take back a request the server already received: a batch that
times out after reaching it can be counted twice when it is resent, and one in
flight at an opt-out may still be counted. A custom `httpClient` that can't
abort (`package:http`'s own clients can) is waited for until the 15 s request
timeout, even after an opt-out, and its request may then still finish
alongside the next one.

The constructor throws only for configuration that is wrong in code: a name
in `allowedEvents` that is not `snake_case`, or `flushInterval`,
`maxBatchSize` or `maxQueueSize` out of range. `appVersion` is sent as
`MAJOR.MINOR.PATCH` (numbers only, each up to 9999), so a `-pre` or `+build`
suffix is stripped: `1.4.0+7` is sent as `1.4.0`. A version that is still not
valid is reported to `onError` and left out of every request, because apps
often derive it at build or run time.

`track` and `flush` never throw, and `flush` and `dispose` never hang: each
request is bounded by the timeouts above. A flush sends what was queued when
it started; events tracked meanwhile go with the next one. Drops, rejections
and delivery failures go to the optional `onError` callback as a
`QuietAnalyticsError` with a `kind`; messages never include props.

## What goes over the wire

```http
POST /v1/events
Content-Type: application/json
X-Firebase-AppCheck: <App Check token>

{
  "v": 1,
  "appVersion": "1.4.0",
  "events": [
    { "name": "note_created", "hour": "2026-11-29T20", "props": { "kind": "audio" } }
  ]
}
```

That is the whole request. The package adds no other headers. The HTTP stack
itself still sends a `User-Agent`: on the Dart VM and in Flutter mobile apps it
is only the Dart version (`Dart/3.x (dart:io)`); in a browser it is the
browser's own, which the package can't change. The server never stores the
network address or that header. It rate-limits by a keyed hash of the address
(IPv6 cut to its /64 prefix) and the day. If daily uniques are turned on, it
also keeps, for the current day only, salted hashes of the address and the
header. By default the salt lives only in the server's memory and is forgotten
at the end of the UTC day; a server can also be set to keep it in its database
for that day. Old hashes are purged.

## License

MIT
