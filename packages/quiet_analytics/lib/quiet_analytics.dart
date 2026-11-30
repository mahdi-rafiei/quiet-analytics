/// Privacy-first analytics for Dart and Flutter. See [QuietAnalytics].
library;

import 'dart:async';
import 'dart:convert';
import 'dart:math';

import 'package:clock/clock.dart';
import 'package:http/http.dart' as http;

// Wire protocol v1 limits, mirrored from protocol/batch.v1.schema.json.
const _maxEventsPerBatch = 50;
const _maxBodyBytes = 32 * 1024;
const _maxProps = 8;
const _maxStringLength = 128;
final _namePattern = RegExp(r'^[a-z][a-z0-9_]{0,63}$');
final _appVersionPattern = RegExp(
  r'^(0|[1-9]\d{0,3})\.(0|[1-9]\d{0,3})\.(0|[1-9]\d{0,3})$',
);

// After failed sends the next flush waits up to 2^5 = 32 flush intervals.
const _maxBackoffDoublings = 5;
// Bounds the backoff from below too, so a failing server sees no storm.
const _minFlushInterval = Duration(seconds: 1);
const _requestTimeout = Duration(seconds: 15);

/// Supplies an App Check token for each request, or `null` to send none.
typedef TokenProvider = FutureOr<String?> Function();

/// Why an event was dropped or not delivered.
enum QuietAnalyticsErrorKind {
  /// `appVersion` was not `MAJOR.MINOR.PATCH`, even without a suffix, so no
  /// request carries it.
  invalidAppVersion,

  /// `track` was called with a name outside `allowedEvents`.
  eventNotAllowed,

  /// The props were invalid.
  invalidProps,

  /// The queue was full and the oldest events were dropped.
  queueOverflow,

  /// The server answered another non-2xx status below 500 (a 4xx other than
  /// 401 and 429, or a 3xx: redirects are never followed); the batch was
  /// dropped. In a browser, a redirect fails the request instead, as
  /// [deliveryFailed].
  batchRejected,

  /// The server took the batch but rejected some events, for example props
  /// outside its schema or an hour too far from its clock.
  eventsRejected,

  /// The token or the request failed or timed out, or the server answered
  /// 401, 429 or 5xx; the events stay queued and the scheduled flush backs
  /// off. An explicit [QuietAnalytics.flush] still tries once.
  deliveryFailed,
}

/// Reported to `onError`; never thrown.
final class QuietAnalyticsError {
  /// Creates an error report.
  const QuietAnalyticsError(
    this.kind,
    this.message, {
    this.statusCode,
    this.cause,
  });

  /// What went wrong.
  final QuietAnalyticsErrorKind kind;

  /// Safe to log: it names events, never props.
  final String message;

  /// The HTTP status, when the server answered.
  final int? statusCode;

  /// The underlying exception, if any.
  final Object? cause;

  @override
  String toString() => 'QuietAnalyticsError(${kind.name}): $message';
}

/// A privacy-first analytics client.
///
/// It sends only events named in [allowedEvents], bucketed to the UTC hour, in
/// batches to a server speaking wire protocol v1. Everything stays in memory:
/// nothing is written to disk, and nothing about the device (no ID, platform,
/// model, locale or time zone) is read or sent.
final class QuietAnalytics {
  /// Creates a client. Nothing is sent until the first event is tracked.
  ///
  /// [tokenProvider] is called before each request; in Flutter, pass
  /// `FirebaseAppCheck.instance.getToken`. Pass [enabled] `false` to start
  /// opted out, for example from the user's stored choice. Timeouts and
  /// opt-outs abort the request in flight. A custom [httpClient] that can't
  /// abort (`package:http`'s own clients can) is waited for until the request
  /// timeout (15 s), even after an opt-out; its request may then still finish
  /// alongside the next one.
  ///
  /// Throws [ArgumentError] for a name in [allowedEvents] that does not match
  /// the protocol or a [flushInterval] under one second, and [RangeError] for
  /// a [maxBatchSize] or [maxQueueSize] out of range. An invalid [appVersion]
  /// is reported to [onError] and left out instead, since apps often derive
  /// it at build or run time.
  QuietAnalytics({
    required this.endpoint,
    required Set<String> allowedEvents,
    this.tokenProvider,
    String? appVersion,
    this.flushInterval = const Duration(seconds: 30),
    this.maxBatchSize = 20,
    this.maxQueueSize = 200,
    this.onError,
    bool enabled = true,
    http.Client? httpClient,
  }) : allowedEvents = Set.unmodifiable(allowedEvents),
       appVersion = _versionCore(appVersion),
       _enabled = enabled,
       _http = httpClient ?? http.Client(),
       _ownsHttp = httpClient == null {
    if (flushInterval < _minFlushInterval) {
      throw ArgumentError.value(
        flushInterval,
        'flushInterval',
        'must be at least $_minFlushInterval',
      );
    }
    RangeError.checkValueInInterval(
      maxBatchSize,
      1,
      _maxEventsPerBatch,
      'maxBatchSize',
    );
    // A smaller queue could never fill a batch.
    if (maxQueueSize < maxBatchSize) {
      throw RangeError.range(maxQueueSize, maxBatchSize, null, 'maxQueueSize');
    }
    // Fail at startup: the server would silently reject every such event.
    for (final name in allowedEvents) {
      if (!_namePattern.hasMatch(name)) {
        throw ArgumentError.value(
          name,
          'allowedEvents',
          'must match $_namePattern',
        );
      }
    }
    if (appVersion != null && this.appVersion == null) {
      _report(
        QuietAnalyticsErrorKind.invalidAppVersion,
        'appVersion "$appVersion" is not MAJOR.MINOR.PATCH; not sent',
      );
    }
  }

  /// Where batches are posted, e.g. `https://api.example.com/v1/events`.
  final Uri endpoint;

  /// The only event names [track] accepts.
  final Set<String> allowedEvents;

  /// Called before each request for the App Check token.
  final TokenProvider? tokenProvider;

  /// Sent as `appVersion`: the given version without a `-pre` or `+build`
  /// suffix, as the protocol requires, so `1.4.0+7` is sent as `1.4.0`.
  /// `null` when none or no valid version was given.
  final String? appVersion;

  /// Queued events are sent this long (at least one second) after the first
  /// one arrives. After failed sends, the wait doubles, up to 32 times this,
  /// until one succeeds.
  final Duration flushInterval;

  /// Events per request (1-50); a queue this long is sent at once.
  final int maxBatchSize;

  /// Most events held in memory, at least [maxBatchSize]; the oldest are
  /// dropped first.
  final int maxQueueSize;

  /// Receives every drop and delivery failure.
  final void Function(QuietAnalyticsError error)? onError;

  final http.Client _http;
  final bool _ownsHttp;
  final _random = Random();
  final _queue = <Map<String, Object>>[];
  Timer? _timer;
  bool _draining = false;
  int _drainOptOuts = 0; // [_optOuts] when the current drain started
  bool _drainAgain = false;
  Future<void> _drained = Future.value();
  Completer<void>? _abort; // aborts the request in flight
  int _failures = 0;
  // Bumped by every opt-out, so a batch taken before it is never sent or
  // queued again, even if the user opts back in meanwhile.
  int _optOuts = 0;
  bool _enabled;
  Future<void>? _disposal;

  /// Whether events are collected. Setting it to `false` drops the queue and
  /// aborts a request or a wait for the App Check token in flight, so nothing
  /// tracked before is sent or queued again, even after opting back in. A
  /// request the server already received may still be counted. The app
  /// persists the user's choice itself.
  bool get enabled => _enabled && _disposal == null;

  set enabled(bool value) {
    _enabled = value;
    if (!value) {
      _optOuts++;
      _queue.clear();
      _cancelTimer();
      _abortRequest();
    }
  }

  /// Events waiting to be sent.
  int get pendingCount => _queue.length;

  /// Queues [name] with optional [props]; returns whether it was queued.
  ///
  /// A name outside [allowedEvents] or invalid props drop the event and
  /// report it to [onError]. Props are at most eight, named like events, with
  /// `String` (up to 128 Unicode code points), finite `num` or `bool` values.
  bool track(String name, [Map<String, Object>? props]) {
    if (!enabled) return false;
    if (!allowedEvents.contains(name)) {
      return _drop(
        QuietAnalyticsErrorKind.eventNotAllowed,
        'event "$name" is not in allowedEvents',
      );
    }
    final invalid = _checkProps(props);
    if (invalid != null) {
      return _drop(
        QuietAnalyticsErrorKind.invalidProps,
        'event "$name" $invalid',
      );
    }
    final event = {
      'name': name,
      // The UTC hour only: exact timestamps let event sequences fingerprint
      // a person.
      'hour': clock.now().toUtc().toIso8601String().substring(0, 13),
      if (props != null && props.isNotEmpty)
        'props': Map<String, Object>.of(props),
    };
    _queue.add(event);
    _trimQueue();
    // While sends fail, only the backed-off timer sends, not every event.
    if (_queue.length >= maxBatchSize && _failures == 0) {
      unawaited(flush());
    } else {
      _scheduleFlush();
    }
    return true;
  }

  /// Sends the events queued now and never throws. While a send is in
  /// progress, it waits for that one instead; events queued since go with the
  /// next flush. It stops at the first failure, keeping the rest queued, and
  /// does not wait out a backoff: while sends fail, each call costs one
  /// request. Call it when the app goes to the background: queued events are
  /// lost if the process is killed.
  Future<void> flush() {
    // One drain at a time, so no event is sent twice and calls never pile up.
    if (!_draining) {
      _drained = _drain();
    } else if (_drainOptOuts != _optOuts) {
      // An opt-out stopped that drain, so it drains again once it ends.
      _drainAgain = true;
    }
    return _drained;
  }

  /// Makes one last attempt to send what is queued, after waiting for a send
  /// in progress (if that one fails, nothing more is tried), then releases
  /// the HTTP client if this instance created it. Later calls to [track] are
  /// ignored, and later calls to [dispose] return the same future.
  Future<void> dispose() => _disposal ??= _dispose();

  Future<void> _dispose() async {
    // The first flush may join a send in progress; the second sends what was
    // queued after that one started, unless sends are failing.
    await flush();
    if (_failures == 0) await flush();
    _queue.clear();
    if (_ownsHttp) _http.close();
  }

  Future<void> _drain() async {
    _draining = true;
    // Only what is queued now, so steady tracking can't keep a flush going.
    var left = _queue.length;
    final optOuts = _drainOptOuts = _optOuts;
    while (left > 0 && _queue.isNotEmpty && optOuts == _optOuts) {
      final batch = _queue.sublist(0, _fittingPrefix(min(left, maxBatchSize)));
      _queue.removeRange(0, batch.length);
      left -= batch.length;
      if (!await _send(batch, optOuts)) break;
    }
    _draining = false;
    if (_drainAgain) {
      _drainAgain = false;
      return _drain();
    }
    _cancelTimer();
    _scheduleFlush();
  }

  /// Sends [batch], taken when [_optOuts] was [optOuts]. Returns whether
  /// draining should go on.
  Future<bool> _send(List<Map<String, Object>> batch, int optOuts) async {
    final abort = _abort = Completer<void>();
    int? status;
    Object? cause;
    try {
      // A stuck token provider must not stall delivery, so it gets a timeout
      // too, and an opt-out ends the wait at once. The provider itself can't
      // be stopped; a token it returns late is ignored.
      final timedOut = Completer<String?>();
      final timer = Timer(
        _requestTimeout,
        () => timedOut.completeError(
          TimeoutException('no App Check token', _requestTimeout),
        ),
      );
      final String? token;
      try {
        token = await Future.any([
          Future.sync(tokenProvider ?? () => null),
          abort.future.then((_) => null),
          timedOut.future,
        ]);
      } finally {
        timer.cancel(); // so no timer outlives an opt-out or dispose()
      }
      if (optOuts != _optOuts) return false;
      final request =
          http.AbortableRequest('POST', endpoint, abortTrigger: abort.future)
            // A followed redirect can turn the POST into a GET that answers
            // 200, so the batch would count as sent but never be ingested.
            ..followRedirects = false
            ..headers['Content-Type'] = 'application/json'
            ..bodyBytes = _encode(batch);
      if (token != null && token.isNotEmpty) {
        request.headers['X-Firebase-AppCheck'] = token;
      }
      final response = await _http
          .send(request)
          .then(http.Response.fromStream)
          .timeout(_requestTimeout);
      status = response.statusCode;
      if (status < 300) {
        _failures = 0;
        final rejected = _rejectedCount(response.bodyBytes);
        if (rejected > 0) {
          _report(
            QuietAnalyticsErrorKind.eventsRejected,
            'server rejected $rejected of ${batch.length} events',
            statusCode: status,
          );
        }
        return true;
      }
      // 401 is kept: the App Check token may just be missing or expired.
      if (status < 500 && status != 401 && status != 429) {
        _failures = 0;
        _report(
          QuietAnalyticsErrorKind.batchRejected,
          'server answered $status; dropped ${batch.length} events',
          statusCode: status,
        );
        return true;
      }
    } catch (e) {
      cause = e;
    } finally {
      // Stops a request that timed out; no effect once the reply is read.
      _abortRequest();
    }

    if (optOuts != _optOuts) return false;
    _failures++;
    _queue.insertAll(0, batch);
    _trimQueue();
    _report(
      QuietAnalyticsErrorKind.deliveryFailed,
      '${status ?? cause}; kept ${batch.length} events for the next flush',
      statusCode: status,
      cause: cause,
    );
    return false;
  }

  // The body is the envelope plus each event's JSON with a comma between
  // them, so sizes add up exactly. One event always fits: at most about 7 KB.
  // Returns how many of the first [limit] events fit in one request.
  int _fittingPrefix(int limit) {
    var size = _encode(const []).length - 1; // the first event has no comma
    var n = 0;
    for (final event in _queue.take(limit)) {
      size += utf8.encode(jsonEncode(event)).length + 1;
      if (size > _maxBodyBytes) break;
      n++;
    }
    return n;
  }

  List<int> _encode(List<Map<String, Object>> events) => utf8.encode(
    jsonEncode({'v': 1, 'appVersion': ?appVersion, 'events': events}),
  );

  void _trimQueue() {
    final excess = _queue.length - maxQueueSize;
    if (excess <= 0) return;
    _queue.removeRange(0, excess);
    _report(
      QuietAnalyticsErrorKind.queueOverflow,
      'queue full; dropped the $excess oldest events',
    );
  }

  void _scheduleFlush() {
    if (!enabled || _queue.isEmpty || _timer != null) return;
    var delay = flushInterval;
    if (_failures > 0) {
      delay *= 1 << min(_failures - 1, _maxBackoffDoublings);
      // Equal jitter: half fixed, half random, so devices that failed
      // together spread out instead of retrying at once.
      delay *= 0.5 + _random.nextDouble() / 2;
    }
    _timer = Timer(delay, () => unawaited(flush()));
  }

  void _abortRequest() {
    _abort?.complete();
    _abort = null;
  }

  void _cancelTimer() {
    _timer?.cancel();
    _timer = null;
  }

  bool _drop(QuietAnalyticsErrorKind kind, String message) {
    _report(kind, message);
    return false;
  }

  void _report(
    QuietAnalyticsErrorKind kind,
    String message, {
    int? statusCode,
    Object? cause,
  }) {
    try {
      onError?.call(
        QuietAnalyticsError(
          kind,
          message,
          statusCode: statusCode,
          cause: cause,
        ),
      );
    } catch (_) {
      // A broken error handler must never break the app.
    }
  }
}

String? _checkProps(Map<String, Object>? props) {
  if (props == null) return null;
  if (props.length > _maxProps) {
    return 'has ${props.length} props; at most $_maxProps allowed';
  }
  for (final MapEntry(:key, :value) in props.entries) {
    if (!_namePattern.hasMatch(key)) {
      return 'has a prop name not matching $_namePattern';
    }
    final ok = switch (value) {
      String() => value.runes.length <= _maxStringLength,
      num() => value.isFinite,
      bool() => true,
      _ => false,
    };
    if (!ok) {
      return 'prop "$key" must be a String of at most $_maxStringLength code points, a finite num or a bool';
    }
  }
  return null;
}

// `1.4.0-beta+7` becomes `1.4.0`; `null` when no valid version is left.
String? _versionCore(String? version) {
  final core = version?.split(RegExp('[-+]')).first;
  return core != null && _appVersionPattern.hasMatch(core) ? core : null;
}

// Best effort: a reply that is not `{"rejected": n, ...}` counts as none.
int _rejectedCount(List<int> body) {
  try {
    final reply = jsonDecode(utf8.decode(body, allowMalformed: true));
    if (reply case {'rejected': final int rejected}) return rejected;
  } on FormatException {
    // Not JSON.
  }
  return 0;
}
