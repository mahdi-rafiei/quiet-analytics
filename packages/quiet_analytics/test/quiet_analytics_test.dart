import 'dart:async';
import 'dart:convert';
import 'dart:io';
import 'dart:math';

import 'package:clock/clock.dart';
import 'package:fake_async/fake_async.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:quiet_analytics/quiet_analytics.dart';
import 'package:test/test.dart';

final endpoint = Uri.parse('https://api.example.com/v1/events');

// The shared fixtures pin the wire format for both packages. They live in the
// repository, not in the published package, whose tests then skip them.
final fixtures = Directory('../../protocol/fixtures');

/// Records requests and answers from [script]: a status code, a response, a
/// future of one, or an exception to throw. The last entry repeats. It records
/// when each request arrived. Like the real clients, it fails a request with
/// [http.RequestAbortedException] when it is aborted before the answer, and
/// counts it in [aborted].
class FakeServer {
  FakeServer([this.script = const [202]]);

  final List<Object> script;
  final requests = <http.Request>[];
  final times = <DateTime>[];
  var aborted = 0;

  late final client = MockClient.streaming((request, body) async {
    requests.add(
      http.Request(request.method, request.url)
        ..headers.addAll(request.headers)
        ..bodyBytes = await body.toBytes(),
    );
    times.add(clock.now());
    final FutureOr<http.Response> answer =
        switch (script[min(requests.length, script.length) - 1]) {
          final int status => http.Response('', status),
          final http.Response response => response,
          final Future<http.Response> response => response,
          final error => throw error,
        };
    var answered = false;
    final response = await Future.any<http.Response>([
      Future.value(answer),
      if (request case http.Abortable(:final abortTrigger?))
        abortTrigger.then<http.Response>((_) {
          if (!answered) aborted++;
          throw http.RequestAbortedException(request.url);
        }),
    ]);
    answered = true;
    return http.StreamedResponse(
      Stream.value(response.bodyBytes),
      response.statusCode,
      headers: response.headers,
    );
  });

  List<Map<String, Object?>> get events => [
    for (final r in requests)
      for (final e in (jsonDecode(r.body) as Map)['events'] as List)
        (e as Map).cast(),
  ];
}

late List<QuietAnalyticsError> errors;

List<QuietAnalyticsErrorKind> get errorKinds => [
  for (final e in errors) e.kind,
];

QuietAnalytics makeClient(
  FakeServer server, {
  TokenProvider? tokenProvider,
  int maxBatchSize = 20,
  int maxQueueSize = 200,
  bool enabled = true,
  String? appVersion,
}) => QuietAnalytics(
  endpoint: endpoint,
  allowedEvents: {'app_open', 'note_created'},
  httpClient: server.client,
  tokenProvider: tokenProvider,
  maxBatchSize: maxBatchSize,
  maxQueueSize: maxQueueSize,
  enabled: enabled,
  appVersion: appVersion,
  onError: errors.add,
);

final now = DateTime.utc(2026, 11, 29, 20, 41, 17);

/// Props of about 1.1 KB, so 29 or more events need two requests.
final largeProps = {for (var i = 0; i < 8; i++) 'p$i': 'x' * 128};

/// Tracks [fixture]'s events, each in its own hour, and returns the bodies
/// sent, or `null` when the client refuses them: the constructor throws or
/// reports an error, or `track` drops an event.
Future<List<Object?>?> replay(Map<String, Object?> fixture) async {
  final events = (fixture['events']! as List).cast<Map<Object?, Object?>>();
  final server = FakeServer();
  final QuietAnalytics analytics;
  try {
    analytics = QuietAnalytics(
      endpoint: endpoint,
      allowedEvents: {for (final e in events) e['name']! as String},
      appVersion: fixture['appVersion'] as String?,
      maxBatchSize: 50,
      httpClient: server.client,
      onError: errors.add,
    );
  } on ArgumentError {
    return null;
  }
  if (errors.isNotEmpty) return null;
  for (final e in events) {
    final hour = DateTime.parse('${e['hour']}:30:00Z');
    final props = e['props'] as Map?;
    final name = e['name']! as String;
    if (!withClock(
      Clock.fixed(hour),
      () => analytics.track(name, props?.cast()),
    )) {
      return null;
    }
  }
  await analytics.flush();
  return [for (final request in server.requests) jsonDecode(request.body)];
}

void main() {
  setUp(() => errors = []);

  group('track', () {
    test('drops an event outside the allowlist', () async {
      final server = FakeServer();
      final analytics = makeClient(server);
      expect(analytics.track('secret_event'), isFalse);
      await analytics.flush();
      expect(server.requests, isEmpty);
      expect(errorKinds, [QuietAnalyticsErrorKind.eventNotAllowed]);
    });

    test('drops invalid props without echoing them', () {
      final analytics = makeClient(FakeServer());
      for (final props in [
        {'email': 'person@example.com', 'when': DateTime(2026)},
        {'n': double.nan},
        {'list': <int>[]},
      ]) {
        expect(analytics.track('app_open', props), isFalse);
      }
      expect(errorKinds, everyElement(QuietAnalyticsErrorKind.invalidProps));
      expect(errors, hasLength(3));
      expect(errors.first.message, isNot(contains('person@example.com')));
    });

    test('survives a throwing onError', () async {
      final server = FakeServer();
      final analytics = QuietAnalytics(
        endpoint: endpoint,
        allowedEvents: {'app_open'},
        httpClient: server.client,
        onError: (_) => throw StateError('handler bug'),
      );
      expect(analytics.track('nope'), isFalse);
      expect(analytics.track('app_open'), isTrue);
      await analytics.flush();
      expect(server.requests, hasLength(1));
    });
  });

  group('constructor', () {
    test('sends appVersion without a pre-release or build suffix', () async {
      for (final (given, sent) in [
        ('1.4.0', '1.4.0'),
        ('1.4.0+7', '1.4.0'),
        ('2.0.0-beta.2+41', '2.0.0'),
        ('0.0.0', '0.0.0'),
        ('9999.9999.9999', '9999.9999.9999'),
      ]) {
        final server = FakeServer();
        final analytics = makeClient(server, appVersion: given)
          ..track('app_open');
        await analytics.flush();
        expect(analytics.appVersion, sent);
        expect(
          (jsonDecode(server.requests.single.body) as Map)['appVersion'],
          sent,
        );
      }
      expect(errors, isEmpty);
    });

    test('reports and leaves out an invalid appVersion', () async {
      for (final version in [
        '1.4',
        '1.4.0.1',
        '01.4.0',
        '10000.0.0',
        'v1.4.0',
        '1.4.0 beta',
        '-1.4.0',
        '3f2a9c0d1e2b4a5f8c7d6e9f0a1b2c3d',
      ]) {
        errors.clear();
        final server = FakeServer();
        final analytics = makeClient(server, appVersion: version)
          ..track('app_open');
        await analytics.flush();
        expect(analytics.appVersion, isNull, reason: version);
        expect(errorKinds, [QuietAnalyticsErrorKind.invalidAppVersion]);
        expect(
          jsonDecode(server.requests.single.body),
          isNot(contains('appVersion')),
        );
      }
    });

    test('rejects a flush interval under one second', () {
      expect(
        () => QuietAnalytics(
          endpoint: endpoint,
          allowedEvents: {},
          flushInterval: const Duration(milliseconds: 999),
        ),
        throwsArgumentError,
      );
    });

    test('rejects a batch size the protocol does not allow', () {
      for (final size in [0, 51]) {
        expect(
          () => QuietAnalytics(
            endpoint: endpoint,
            allowedEvents: {},
            maxBatchSize: size,
          ),
          throwsRangeError,
        );
      }
    });

    test('rejects a queue that could not fill a batch', () {
      expect(
        () => QuietAnalytics(
          endpoint: endpoint,
          allowedEvents: {},
          maxQueueSize: 19,
        ),
        throwsRangeError,
      );
    });
  });

  group('wire format', () {
    test('sends exactly the v1 envelope and the App Check header', () async {
      final server = FakeServer();
      final analytics = makeClient(
        server,
        appVersion: '1.4.0',
        tokenProvider: () async => 'token-123',
      );
      withClock(Clock.fixed(now), () {
        analytics
          ..track('note_created', {'kind': 'audio', 'n': 2, 'ok': true})
          ..track('app_open', {});
      });
      await analytics.flush();

      final request = server.requests.single;
      expect(request.method, 'POST');
      expect(request.url, endpoint);
      expect(request.headers, {
        'Content-Type': 'application/json',
        'X-Firebase-AppCheck': 'token-123',
      });
      expect(server.aborted, 0);
      expect(jsonDecode(request.body), {
        'v': 1,
        'appVersion': '1.4.0',
        'events': [
          {
            'name': 'note_created',
            'hour': '2026-11-29T20',
            'props': {'kind': 'audio', 'n': 2, 'ok': true},
          },
          {'name': 'app_open', 'hour': '2026-11-29T20'},
        ],
      });
    });

    test('omits appVersion and the token header when absent', () async {
      final server = FakeServer();
      final analytics = makeClient(server, tokenProvider: () => null);
      analytics.track('app_open');
      await analytics.flush();
      final request = server.requests.single;
      expect(request.headers.keys, ['Content-Type']);
      expect(jsonDecode(request.body), isNot(contains('appVersion')));
    });

    test('buckets local time to the UTC hour', () async {
      final server = FakeServer();
      final local = DateTime(2026, 1, 2, 3, 59, 59);
      final analytics = makeClient(server);
      withClock(Clock.fixed(local), () => analytics.track('app_open'));
      await analytics.flush();
      final utc = local.toUtc();
      String pad(int n) => '$n'.padLeft(2, '0');
      expect(
        server.events.single['hour'],
        '${utc.year}-${pad(utc.month)}-${pad(utc.day)}T${pad(utc.hour)}',
      );
    });

    test('copies props, so later changes by the caller are not sent', () async {
      final server = FakeServer();
      final analytics = makeClient(server);
      final props = <String, Object>{'kind': 'audio'};
      analytics.track('note_created', props);
      props['kind'] = 'text';
      await analytics.flush();
      expect(server.events.single['props'], {'kind': 'audio'});
    });
  });

  List<File> validFixtures() => [
    if (fixtures.existsSync())
      for (final file in Directory('${fixtures.path}/valid').listSync())
        if (file is File && file.path.endsWith('.json')) file,
  ];
  Map<String, Object?> read(File file) =>
      (jsonDecode(file.readAsStringSync()) as Map).cast();

  // Invalid inputs the client takes from the app; it must refuse them. The
  // other invalid fixtures are shapes the client can't build.
  const refused = {
    'app-version-device-id.json',
    'app-version-too-long.json',
    'bad-event-name.json',
    'bad-prop-name.json',
    'long-string-prop.json',
    'nine-props.json',
    'object-prop-value.json',
  };

  group(
    'protocol fixtures',
    skip: !fixtures.existsSync() ? 'needs protocol/ from the repository' : null,
    () {
      for (final file in validFixtures()) {
        test('reproduces ${file.uri.pathSegments.last}', () async {
          final fixture = read(file);
          expect(await replay(fixture), [fixture]);
          expect(errors, isEmpty);
        });
      }

      for (final name in refused) {
        test('refuses $name', () async {
          expect(
            await replay(read(File('${fixtures.path}/invalid/$name'))),
            isNull,
          );
        });
      }
    },
  );

  // The core rule: never read or store a device identifier or device details.
  test('lib/ uses no device, platform, locale or storage API', () {
    final banned = RegExp(
      r'''import\s+['"](dart:io|dart:html|package:(web|flutter|device_info|shared_preferences|path_provider))'''
      r'|Platform\.|timeZone|[Ll]ocale\b',
    );
    for (final file in Directory(
      'lib',
    ).listSync(recursive: true).whereType<File>()) {
      final code = file.readAsLinesSync().map(
        (l) => l.replaceFirst(RegExp('//.*'), ''),
      );
      expect(code.where(banned.hasMatch), isEmpty, reason: file.path);
    }
  });

  group('batching', () {
    test('sends at maxBatchSize events, or flushInterval after the first', () {
      fakeAsync((async) {
        final server = FakeServer();
        final analytics = makeClient(server, maxBatchSize: 2);
        analytics.track('app_open');
        async.elapse(const Duration(seconds: 29));
        expect(server.requests, isEmpty);
        analytics.track('app_open');
        async.flushMicrotasks();
        expect(server.requests, hasLength(1));

        analytics.track('app_open');
        async.elapse(const Duration(seconds: 30));
        expect(server.requests, hasLength(2));
      });
    });

    test('keeps no timer while idle', () {
      fakeAsync((async) {
        makeClient(FakeServer());
        expect(async.pendingTimers, isEmpty);
      });
    });

    test('splits batches so every body fits in 32 KB', () async {
      final server = FakeServer();
      final analytics = makeClient(server, maxBatchSize: 50);
      for (var i = 0; i < 50; i++) {
        analytics.track('note_created', largeProps);
      }
      await analytics.flush();
      expect(
        [
          for (final r in server.requests)
            ((jsonDecode(r.body) as Map)['events'] as List).length,
        ],
        [28, 22],
      );
      // The first batch is full: one more event and its comma would not fit.
      final eventBytes = utf8.encode(jsonEncode(server.events.first)).length;
      expect(
        server.requests.first.bodyBytes.length,
        allOf(
          lessThanOrEqualTo(32 * 1024),
          greaterThan(32 * 1024 - eventBytes - 1),
        ),
      );
    });

    test('a rejected batch does not stop the next one', () async {
      final server = FakeServer([400, 202]);
      final analytics = makeClient(server, maxBatchSize: 50);
      for (var i = 0; i < 40; i++) {
        analytics.track('note_created', largeProps);
      }
      await analytics.flush();
      expect(server.requests, hasLength(2));
      expect(server.events, hasLength(40));
      expect(analytics.pendingCount, 0);
      expect(errorKinds, [QuietAnalyticsErrorKind.batchRejected]);
    });

    test('opt-out during a batch sends no later batch of that flush', () {
      fakeAsync((async) {
        final server = FakeServer([Completer<http.Response>().future, 202]);
        final analytics = makeClient(server, maxBatchSize: 50);
        for (var i = 0; i < 40; i++) {
          analytics.track('note_created', largeProps);
        }
        unawaited(analytics.flush());
        async.flushMicrotasks();
        analytics
          ..enabled = false
          ..enabled = true
          ..track('app_open');
        async.elapse(const Duration(minutes: 1));
        expect(server.requests, hasLength(2));
        expect(server.events.skip(28).map((e) => e['name']), ['app_open']);
        expect(analytics.pendingCount, 0);
      });
    });

    test('drops the oldest events when the queue is full', () async {
      final server = FakeServer([503, 202]);
      final analytics = makeClient(server, maxBatchSize: 3, maxQueueSize: 3);
      for (var i = 0; i < 5; i++) {
        analytics.track('note_created', {'i': i});
      }
      await analytics.flush(); // 0-2 fail and return to the queue, 0-1 drop
      await analytics.flush();
      expect(
        [for (final e in server.events) (e['props'] as Map)['i']],
        [0, 1, 2, 2, 3, 4],
      );
      expect(errorKinds, [
        QuietAnalyticsErrorKind.queueOverflow,
        QuietAnalyticsErrorKind.deliveryFailed,
      ]);
    });

    test('a flush sends only what was queued when it started', () {
      fakeAsync((async) {
        final server = FakeServer([
          Future.delayed(
            const Duration(milliseconds: 300),
            () => http.Response('', 202),
          ),
          202,
        ]);
        final analytics = makeClient(server)..track('app_open');
        var flushed = false;
        analytics.flush().then((_) => flushed = true);
        for (var i = 0; i < 4; i++) {
          async.elapse(const Duration(milliseconds: 100));
          analytics.track('note_created');
        }
        expect(flushed, isTrue);
        expect(server.requests, hasLength(1));
        expect(analytics.pendingCount, 4);
        async.elapse(const Duration(seconds: 30));
        expect(server.requests, hasLength(2));
        expect(server.events, hasLength(5));
      });
    });
  });

  group('failures', () {
    for (final failure in <Object>[
      503,
      429,
      401, // App Check not ready yet, or the token expired
      http.ClientException('offline'),
    ]) {
      test('keeps the events on $failure and retries after 15-30 s', () {
        fakeAsync((async) {
          final server = FakeServer([failure, 202]);
          final analytics = makeClient(server)..track('app_open');
          unawaited(analytics.flush());
          async.flushMicrotasks();
          expect(server.requests, hasLength(1));
          expect(analytics.pendingCount, 1);
          expect(errorKinds, [QuietAnalyticsErrorKind.deliveryFailed]);

          async.elapse(const Duration(milliseconds: 14999));
          expect(server.requests, hasLength(1));
          async.elapse(const Duration(seconds: 16));
          expect(server.requests, hasLength(2));
          expect(analytics.pendingCount, 0);
        });
      });
    }

    for (final status in [307, 400]) {
      test('drops the batch on $status without retrying', () async {
        final server = FakeServer([status]);
        final analytics = makeClient(server)..track('app_open');
        await analytics.flush();
        expect(server.requests, hasLength(1));
        expect(analytics.pendingCount, 0);
        expect(errorKinds, [QuietAnalyticsErrorKind.batchRejected]);
        expect(errors.single.statusCode, status);
      });
    }

    test('never follows a redirect', () async {
      // A real server, since only a real client follows redirects.
      final server = await HttpServer.bind(InternetAddress.loopbackIPv4, 0);
      addTearDown(() => server.close(force: true));
      final received = <String>[];
      server.listen((request) async {
        received.add('${request.method} ${request.uri.path}');
        await request.drain<void>();
        request.response
          ..statusCode = HttpStatus.seeOther
          ..headers.set(HttpHeaders.locationHeader, '/elsewhere');
        await request.response.close();
      });
      final analytics = QuietAnalytics(
        endpoint: Uri.parse('http://127.0.0.1:${server.port}/v1/events'),
        allowedEvents: {'app_open'},
        onError: errors.add,
      )..track('app_open');
      await analytics.dispose();
      expect(received, ['POST /v1/events']);
      expect(errorKinds, [QuietAnalyticsErrorKind.batchRejected]);
      expect(errors.single.statusCode, 303);
    });

    test('reports events the server rejected in a 202', () async {
      final server = FakeServer([
        http.Response('{"accepted":1,"rejected":2}', 202),
        http.Response('not json', 202),
        http.Response.bytes(
          [0xff, 0xfe],
          202,
          headers: {'content-type': 'application/json; charset=utf-8'},
        ),
        http.Response('{"accepted":1,"rejected":0}', 202),
      ]);
      final analytics = makeClient(server, maxBatchSize: 3);
      for (var i = 0; i < 3; i++) {
        analytics.track('note_created', {'kind': 'video'});
      }
      await analytics.flush();
      for (var i = 0; i < 3; i++) {
        analytics.track('app_open');
        await analytics.flush();
      }
      expect(server.requests, hasLength(4));
      expect(analytics.pendingCount, 0);
      expect(errorKinds, [QuietAnalyticsErrorKind.eventsRejected]);
      expect(errors.single.message, 'server rejected 2 of 3 events');
      expect(errors.single.statusCode, 202);
    });

    test('backs off exponentially up to 32 intervals, reset by a success', () {
      fakeAsync((async) {
        final server = FakeServer([...List.filled(8, 503), 202]);
        final analytics = makeClient(server)..track('app_open');
        unawaited(analytics.flush());
        async.elapse(const Duration(hours: 2));
        expect(server.times, hasLength(9));
        expect(analytics.pendingCount, 0);
        for (var i = 0; i < 8; i++) {
          final backoff = const Duration(seconds: 30) * (1 << min(i, 5));
          expect(
            server.times[i + 1].difference(server.times[i]),
            allOf(
              greaterThanOrEqualTo(backoff ~/ 2),
              lessThanOrEqualTo(backoff),
            ),
          );
        }

        final trackedAt = clock.now();
        analytics.track('app_open');
        async.elapse(const Duration(seconds: 30));
        expect(server.times, hasLength(10));
        expect(
          server.times.last.difference(trackedAt),
          const Duration(seconds: 30),
        );
      });
    });

    test('an outage costs a few requests, not one per event', () {
      fakeAsync((async) {
        final server = FakeServer([503]);
        final analytics = makeClient(server);
        for (var i = 0; i < 600; i++) {
          analytics.track('app_open');
          async.elapse(const Duration(seconds: 1));
        }
        // 1 at 20 events, then backoffs of 15-30 s, 30-60 s, 1-2 min, ...
        expect(server.requests.length, inInclusiveRange(5, 6));
        expect(analytics.pendingCount, 200);

        final sent = server.requests.length;
        var flushed = false, disposed = false;
        analytics.flush().then((_) => flushed = true);
        async.flushMicrotasks();
        expect(flushed, isTrue);
        analytics.dispose().then((_) => disposed = true);
        async.flushMicrotasks();
        expect(disposed, isTrue);
        expect(server.requests, hasLength(sent + 2));
        expect(async.pendingTimers, isEmpty);
      });
    });

    test('a stuck token provider times out and never sends late', () {
      fakeAsync((async) {
        final token = Completer<String>();
        final server = FakeServer();
        final analytics = makeClient(server, tokenProvider: () => token.future)
          ..track('app_open');
        var disposed = false;
        analytics.dispose().then((_) => disposed = true);
        async.elapse(const Duration(seconds: 15));
        expect(disposed, isTrue);
        expect(errors.single.cause, isA<TimeoutException>());

        token.complete('late');
        async.flushMicrotasks();
        expect(server.requests, isEmpty);
      });
    });

    test('a stuck request is aborted after 15 s and keeps the events', () {
      fakeAsync((async) {
        final server = FakeServer([Completer<http.Response>().future, 202]);
        final analytics = makeClient(server)..track('app_open');
        unawaited(analytics.flush());
        async.elapse(const Duration(milliseconds: 14999));
        expect(server.aborted, 0);
        async.elapse(const Duration(milliseconds: 1));
        expect(server.aborted, 1);
        expect(errorKinds, [QuietAnalyticsErrorKind.deliveryFailed]);
        expect(analytics.pendingCount, 1);
        async.elapse(const Duration(seconds: 30));
        expect(server.requests, hasLength(2));
        expect(analytics.pendingCount, 0);
      });
    });

    test('retries when the token provider throws', () {
      fakeAsync((async) {
        var calls = 0;
        final server = FakeServer();
        final analytics = makeClient(
          server,
          tokenProvider: () =>
              calls++ == 0 ? throw StateError('no token') : 't',
        )..track('app_open');
        unawaited(analytics.flush());
        async.elapse(const Duration(seconds: 30));
        expect(server.requests.single.headers['X-Firebase-AppCheck'], 't');
      });
    });
  });

  group('opt-out and lifecycle', () {
    test('disabling drops the queue, a pending retry and the timer', () {
      fakeAsync((async) {
        final server = FakeServer([500, 202]);
        final analytics = makeClient(server)..track('app_open');
        unawaited(analytics.flush());
        async.flushMicrotasks();
        analytics
          ..track('app_open')
          ..enabled = false;
        expect(analytics.track('app_open'), isFalse);
        async.elapse(const Duration(minutes: 1));
        expect(server.requests, hasLength(1));
        expect(analytics.pendingCount, 0);
        expect(async.pendingTimers, isEmpty);
      });
    });

    test('opt-out aborts a request in flight and never queues it again', () {
      fakeAsync((async) {
        final server = FakeServer([Completer<http.Response>().future, 202]);
        final analytics = makeClient(server)..track('note_created', {'i': 0});
        var flushed = false;
        analytics.flush().then((_) => flushed = true);
        async.flushMicrotasks();
        analytics
          ..enabled = false
          ..enabled = true;
        async.flushMicrotasks();
        expect(server.aborted, 1);
        expect(flushed, isTrue);
        expect(analytics.pendingCount, 0);
        expect(errors, isEmpty);

        analytics.track('note_created', {'i': 1});
        async.elapse(const Duration(minutes: 1));
        // Only the new event follows the aborted request.
        expect(
          [for (final e in server.events) e['props']],
          [
            {'i': 0},
            {'i': 1},
          ],
        );
      });
    });

    test('opt-out while fetching the token sends nothing, even after '
        'opting back in', () {
      fakeAsync((async) {
        final token = Completer<String>();
        final server = FakeServer();
        final analytics = makeClient(server, tokenProvider: () => token.future)
          ..track('app_open');
        unawaited(analytics.flush());
        async.flushMicrotasks();
        analytics
          ..enabled = false
          ..enabled = true;
        token.complete('t');
        async.elapse(const Duration(minutes: 1));
        expect(server.requests, isEmpty);
        expect(analytics.pendingCount, 0);
      });
    });

    test('opt-out ends a wait for the token, so the next flush sends', () {
      fakeAsync((async) {
        final stuck = Completer<String>();
        var calls = 0;
        final server = FakeServer();
        final analytics = makeClient(
          server,
          tokenProvider: () => calls++ == 0 ? stuck.future : 't',
        )..track('app_open');
        unawaited(analytics.flush());
        async.flushMicrotasks();
        analytics
          ..enabled = false
          ..enabled = true
          ..track('note_created');
        var flushed = false;
        analytics.flush().then((_) => flushed = true);
        async.flushMicrotasks();
        expect(flushed, isTrue);
        expect(server.events.map((e) => e['name']), ['note_created']);
        expect(analytics.pendingCount, 0);
        expect(errors, isEmpty);

        // The given-up wait leaves no timeout timer behind.
        unawaited(analytics.dispose());
        async.flushMicrotasks();
        expect(async.pendingTimers, isEmpty);
      });
    });

    test('can start opted out and be enabled later', () async {
      final server = FakeServer();
      final analytics = makeClient(server, enabled: false);
      expect(analytics.track('app_open'), isFalse);
      analytics.enabled = true;
      expect(analytics.track('app_open'), isTrue);
      await analytics.flush();
      expect(server.events, hasLength(1));
    });

    test('dispose tries once, then ignores track', () async {
      final server = FakeServer([500]);
      final analytics = makeClient(server)..track('app_open');
      await analytics.dispose();
      expect(server.requests, hasLength(1));
      expect(analytics.track('app_open'), isFalse);
      await analytics.flush();
      expect(server.requests, hasLength(1));
    });

    test('dispose joins a send in flight, then sends the rest once', () {
      fakeAsync((async) {
        final response = Completer<http.Response>();
        final server = FakeServer([response.future, 202]);
        final analytics = makeClient(server)..track('app_open');
        unawaited(analytics.flush());
        async.flushMicrotasks();
        analytics.track('note_created');
        var disposed = 0;
        final disposal = analytics.dispose()..then((_) => disposed++);
        expect(analytics.dispose(), same(disposal));
        async.flushMicrotasks();
        expect(disposed, 0);
        response.complete(http.Response('', 202));
        async.flushMicrotasks();
        expect(disposed, 1);
        expect(server.events.map((e) => e['name']), [
          'app_open',
          'note_created',
        ]);
        expect(async.pendingTimers, isEmpty);
      });
    });
  });
}
