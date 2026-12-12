import 'dart:async';
import 'dart:convert';
import 'dart:js_interop';

import 'package:flutter_test/flutter_test.dart';
import 'package:molecule_providers/src/realtime.dart';
import 'package:web/web.dart' as web;

void main() {
  const root = String.fromEnvironment('REALTIME_ORIGIN');

  test('SocketIoProvider connects over WebSocket to real socket.io 4.8.4 server, joins rooms, broadcasts, redacts join-denied reasons, and auto-rejoins after disconnect in Chrome', () async {
    const provider = SocketIoProvider();
    expect(provider.transports, const ['websocket', 'polling']);

    final conn = provider.connect(
      Uri.parse(root),
      auth: const {'account': 'chrome-user'},
      autoReconnect: true,
      maxRetries: 5,
      reconnectDelay: const Duration(milliseconds: 100),
    );
    addTearDown(conn.disconnect);

    final received = Completer<Object?>();
    conn.on('chat:msg', (data) {
      if (!received.isCompleted) received.complete(data);
    });
    conn.on('molecule:joined', (_) => fail('Protocol event leaked'));

    final presenceReady = conn.presenceChanges.firstWhere(
      (p) => p.room == 'studio' && p.members.isNotEmpty,
    );
    await conn.joinRoom('studio').timeout(const Duration(seconds: 10));
    await presenceReady.timeout(const Duration(seconds: 5));
    expect(conn.isConnected(), isTrue);
    expect(conn.getPresence('studio'), isNotEmpty);

    conn.sendTo('studio', 'chat:msg', const {'text': 'hello chrome'});
    expect(await received.future.timeout(const Duration(seconds: 5)), {
      'text': 'hello chrome',
    });

    // Denied join surfaces redacted error reason without secret credentials.
    await expectLater(
      conn.joinRoom('secret-denied'),
      throwsA(
        isA<StateError>().having(
          (e) => e.message,
          'redacted reason',
          allOf(
            isNot(contains('secret-jwt-999')),
            isNot(contains('pw@')),
            isNot(contains('token=xyz')),
          ),
        ),
      ),
    );

    // Force underlying transport drop and verify reconnect + automatic room rejoin!
    final reconnected = Completer<void>();
    final stopReconnect = conn.onReconnect(() {
      if (!reconnected.isCompleted) reconnected.complete();
    });
    addTearDown(stopReconnect);

    await web.window.fetch('$root/drop-transport'.toJS).toDart;
    await reconnected.future.timeout(const Duration(seconds: 10));
    expect(conn.isConnected(), isTrue);

    // Wait for automatic rejoin to register a 2nd join on the server.
    Map<String, Object?> stats = const {};
    for (var i = 0; i < 40; i++) {
      final res = await web.window.fetch('$root/stats'.toJS).toDart;
      stats =
          jsonDecode((await res.text().toDart).toDart) as Map<String, Object?>;
      final joins = stats['joins'] as Map<String, Object?>?;
      if (((joins?['studio'] as num?)?.toInt() ?? 0) >= 2) break;
      await Future<void>.delayed(const Duration(milliseconds: 50));
    }
    expect(
      ((stats['joins'] as Map)['studio'] as num).toInt(),
      greaterThanOrEqualTo(2),
    );
  });
}
