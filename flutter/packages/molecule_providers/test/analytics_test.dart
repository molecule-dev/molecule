import 'dart:async';

import 'package:flutter_test/flutter_test.dart';
import 'package:molecule_core/molecule_core.dart';
import 'package:molecule_providers/molecule_providers.dart';

void main() {
  test('analytics captures auth, page, lifecycle, HTTP and push events across provider swaps', () async {
    final routes = StreamController<Uri>.broadcast(sync: true);
    final auth = StreamController<AuthActivity>.broadcast(sync: true);
    final lifecycle = StreamController<AppTransition>.broadcast(sync: true);
    final push = StreamController<PushActivity>.broadcast(sync: true);
    final http = StreamController<HttpFailure>.broadcast(sync: true);
    final deep = StreamController<Uri>.broadcast(sync: true);
    final reports = <Object>[];
    final tracking = AutoTracking(
      routes: routes.stream,
      auth: auth.stream,
      lifecycle: lifecycle.stream,
      push: push.stream,
      httpErrors: http.stream,
      deepLinks: deep.stream,
      onError: (error, _) => reports.add(error),
    );
    final entries = <Properties>[];
    routes.add(Uri.parse('/before'));
    setProvider(
      analyticsBond,
      Telemetry(sink: entries.add, analyticsEnabled: true),
    );
    addTearDown(() => unbond(analyticsBond));
    auth.add((
      action: AuthAction.login,
      identity: (userId: 'alice', traits: {'tier': 'starter'}),
      error: null,
    ));
    routes.add(Uri.parse('/home?code=private'));
    lifecycle.add((previous: 'active', current: 'background'));
    lifecycle.add((previous: 'background', current: 'background'));
    lifecycle.add((previous: 'background', current: 'active'));
    http.add((
      status: 404,
      method: 'GET',
      uri: Uri.parse('/missing?key=private'),
      message: 'missing',
    ));
    push.add((
      id: '1',
      title: 'ping',
      foreground: true,
      tapped: false,
      actionId: null,
    ));
    push.add((
      id: '1',
      title: 'ping',
      foreground: true,
      tapped: true,
      actionId: 'open',
    ));
    deep.add(Uri.parse('demo://app/order?token=private'));
    auth.add((action: AuthAction.logout, identity: null, error: null));
    await tracking.flush();
    expect(entries.map((row) => row['event'] ?? row['kind']), [
      'identify',
      'auth.login',
      'page',
      'app.background',
      'app.foreground',
      'http.error',
      'push.received',
      'push.tapped',
      'deeplink.open',
      'auth.logout',
      'reset',
    ]);
    expect(entries[2]['userId'], 'alice');
    expect(entries[2]['path'], '/home');
    expect(entries.toString(), isNot(contains('private')));
    expect(entries.last.containsKey('userId'), isFalse);
    final swapped = <Properties>[];
    setProvider(
      analyticsBond,
      Telemetry(
        sink: (payload) {
          if (payload['kind'] == 'identify') throw StateError('unavailable');
          swapped.add(payload);
        },
        analyticsEnabled: true,
      ),
    );
    auth.add((
      action: AuthAction.register,
      identity: (userId: 'bob', traits: {}),
      error: null,
    ));
    await tracking.dispose();
    expect(swapped.single['event'], 'auth.register');
    expect(reports.single, isA<StateError>());
    for (final source in [routes, auth, lifecycle, push, http, deep]) {
      expect(source.hasListener, isFalse);
      await source.close();
    }
  });

  test('analytics flush waits for transports and snapshots redact URL credentials and encoded secrets', () async {
    final gate = Completer<void>();
    final entries = <Properties>[];
    final telemetry = Telemetry(
      sink: (row) async {
        await gate.future;
        entries.add(row);
      },
      analyticsEnabled: true,
    );
    final properties = <String, Object?>{
      '%74oken': 'hidden',
      'statusCode': 401,
      'url': 'https://user:hidden@example.org/path?code=hidden#hidden',
    };
    final operation = telemetry.group('team', traits: properties);
    properties['statusCode'] = 500;
    var flushed = false;
    final flush = telemetry.flush().then((_) {
      flushed = true;
    });
    await Future<void>.delayed(Duration.zero);
    expect(flushed, isFalse);
    gate.complete();
    await operation;
    await flush;
    expect(flushed, isTrue);
    expect(entries.single['traits'], {
      '%74oken': '[REDACTED]',
      'statusCode': 401,
      'url': 'https://example.org/path',
    });
  });
}
