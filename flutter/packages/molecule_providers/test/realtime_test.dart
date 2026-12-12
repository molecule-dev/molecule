import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:molecule_core/molecule_core.dart';
import 'package:molecule_providers/molecule_providers.dart';

void main() {
  test('Socket.IO WebSocket confirms joins, buffers sends, isolates presence and rejects denied rooms', () async {
    final server = await HttpServer.bind(InternetAddress.loopbackIPv4, 0);
    final connections = <WebSocket>[];
    final messages = <Object?>[];
    final left = Completer<void>();
    server.listen((request) async {
      expect(request.uri.path, '/socket.io/');
      expect(request.uri.queryParameters['transport'], 'websocket');
      final socket = await WebSocketTransformer.upgrade(request);
      connections.add(socket);
      socket.add(
        '0${jsonEncode({'sid': 'connection', 'upgrades': [], 'pingInterval': 25000, 'pingTimeout': 20000, 'maxPayload': 1000000})}',
      );
      void emit(String event, Object? payload) =>
          socket.add('42${jsonEncode([event, payload])}');
      socket.listen((packet) {
        final frame = packet as String;
        if (frame.startsWith('40')) {
          expect(jsonDecode(frame.substring(2)), {'account': 'viewer'});
          socket.add('40{"sid":"client"}');
        } else if (frame.startsWith('42')) {
          final event = jsonDecode(frame.substring(2)) as List;
          messages.add(event);
          final payload = event.last as Map;
          final room = payload['room'];
          switch (event.first) {
            case 'molecule:join':
              if (room == 'forbidden') {
                emit('molecule:join-denied', {'room': room});
              } else {
                emit('molecule:joined', {'room': room});
                emit('molecule:presence', {
                  'room': room,
                  'presence': [
                    {
                      'clientId': 'client',
                      'metadata': {'role': 'viewer'},
                    },
                    {'invalid': true},
                  ],
                });
              }
            case 'molecule:room-send':
              emit(payload['event'] as String, payload['data']);
            case 'broadcast':
              emit('broadcast', payload);
            case 'molecule:leave':
              left.complete();
          }
        }
      });
    });
    expect(isBonded(realtimeBond), isFalse);
    setProvider(realtimeBond, const SocketIoProvider());
    addTearDown(() => unbond(realtimeBond));
    final client = await connectRealtime(
      Uri.parse('http://127.0.0.1:${server.port}'),
      options: const ConnectionOptions(
        auth: {'account': 'viewer'},
        maxRetries: 2,
        reconnectDelay: Duration(milliseconds: 100),
      ),
    );
    addTearDown(() async {
      client.disconnect();
      for (final socket in connections) {
        await socket.close();
      }
      await server.close(force: true);
    });
    expect(client.isConnected(), isFalse);
    final reconnects = <bool>[];
    final stop = client.onReconnect(
      () => reconnects.add(client.wasRecovered()),
    );
    final snapshots = <String, List<PresenceInfo>>{};
    final cancelPresence = client.onPresenceChange(
      (members, room) => snapshots[room] = members,
    );
    final chats = <Object?>[];
    client.on('chat', chats.add);
    client.on('chat', chats.add);
    client.on('molecule:joined', (_) => fail('Protocol event leaked'));
    final presence = client.presenceChanges.first;
    final event = client.events.first;
    final joining = client.joinRoom('lobby');
    client.sendTo('lobby', 'chat', {'body': 'hello'});
    await joining.timeout(const Duration(seconds: 10));
    expect(client.state.value, RealtimeState.connected);
    expect((await presence).room, 'lobby');
    expect(client.getPresence('lobby').single.clientId, 'client');
    expect(client.getPresence('lobby').single.metadata, {'role': 'viewer'});
    expect(client.getPresence('other'), isEmpty);
    expect(client.isConnected(), isTrue);
    final response = await event;
    expect(response.event, 'chat');
    expect(response.data, {'body': 'hello'});
    expect(messages, [
      [
        'molecule:join',
        {'room': 'lobby'},
      ],
      [
        'molecule:room-send',
        {
          'room': 'lobby',
          'event': 'chat',
          'data': {'body': 'hello'},
        },
      ],
    ]);
    expect(snapshots['lobby']!.single.clientId, 'client');
    expect(chats, [
      {'body': 'hello'},
    ]);
    expect(reconnects, isEmpty);
    final broadcast = Completer<Object?>();
    void unexpected(Object? data) => fail('off callback invoked');
    client.on('broadcast', unexpected);
    client.off('broadcast', unexpected);
    client.on('broadcast', broadcast.complete);
    client.send('broadcast', {'value': 1});
    expect(await broadcast.future, {'value': 1});
    client.off('broadcast');
    final states = <RealtimeState>[];
    final cancelState = client.onStateChange(states.add);
    final rejoined = client.presenceChanges.firstWhere(
      (event) => event.members.isNotEmpty,
    );
    await connections.single.close();
    expect((await rejoined.timeout(const Duration(seconds: 10))).room, 'lobby');
    expect(states, [RealtimeState.reconnecting, RealtimeState.connected]);
    expect(connections.length, 2);
    expect(reconnects, [false]);
    cancelState();
    cancelPresence();
    stop();
    expect(messages.last, [
      'molecule:join',
      {'room': 'lobby'},
    ]);
    await expectLater(client.joinRoom('forbidden'), throwsStateError);
    expect(() => client.send('molecule:joined', {}), throwsArgumentError);
    await client.leaveRoom('lobby');
    await left.future;
    expect(client.getPresence('lobby'), isEmpty);
    expect(() => client.sendTo('lobby', 'chat', {}), throwsStateError);
    client.disconnect();
    expect(client.state.value, RealtimeState.disconnected);
    expect(client.getState(), RealtimeState.disconnected);
    expect(states, [RealtimeState.reconnecting, RealtimeState.connected]);
    final noRetry = getProvider(realtimeBond).connect(
      Uri.parse('http://127.0.0.1:${server.port}'),
      auth: {'account': 'viewer'},
      autoReconnect: false,
    );
    addTearDown(noRetry.disconnect);
    final terminal = Completer<void>();
    noRetry.onStateChange((state) {
      expect(state, isNot(RealtimeState.reconnecting));
      if (state == RealtimeState.disconnected) terminal.complete();
    });
    await noRetry.joinRoom('lobby');
    await connections.last.close();
    await terminal.future.timeout(const Duration(seconds: 5));
    expect(noRetry.isConnected(), isFalse);
    expect(noRetry.getPresence('lobby'), isEmpty);
  });
}
