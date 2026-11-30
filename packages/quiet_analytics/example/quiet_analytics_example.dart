// A minimal, runnable example. In a Flutter app, create one instance at
// startup, call `flush()` when the app is paused, and wire `tokenProvider` to
// `FirebaseAppCheck.instance.getToken()`.
import 'package:quiet_analytics/quiet_analytics.dart';

Future<void> main() async {
  final analytics = QuietAnalytics(
    endpoint: Uri.parse('https://api.example.com/v1/events'),
    allowedEvents: {'app_open', 'note_created', 'paywall_shown'},
    appVersion: '1.4.0', // optional, explicit
    onError: (error) => print(error),
  );

  analytics.track('app_open');
  analytics.track('note_created', {'kind': 'audio'});
  analytics.track('typo_event'); // dropped, reported to onError

  await analytics.flush(); // e.g. on AppLifecycleState.paused
  analytics.enabled = false; // user opt-out; persist the choice yourself
  await analytics.dispose();
}
