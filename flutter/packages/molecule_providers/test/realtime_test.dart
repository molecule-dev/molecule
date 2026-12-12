import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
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
                    {'clientId': 'client'},
                  ],
                });
              }
            case 'molecule:room-send':
              emit(payload['event'] as String, payload['data']);
            case 'molecule:leave':
              left.complete();
          }
        }
      });
    });
    final client = const SocketIoProvider().connect(
      Uri.parse('http://127.0.0.1:${server.port}'),
      retries: 0,
    );
    addTearDown(() async {
      client.disconnect();
      for (final socket in connections) {
        await socket.close();
      }
      await server.close(force: true);
    });
    final presence = client.presenceChanges.first;
    final event = client.events.first;
    final joining = client.joinRoom('lobby');
    client.sendTo('lobby', 'chat', {'body': 'hello'});
    await joining.timeout(const Duration(seconds: 10));
    expect(client.state.value, RealtimeState.connected);
    expect((await presence).room, 'lobby');
    expect(client.getPresence('lobby').single['clientId'], 'client');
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
    await expectLater(client.joinRoom('forbidden'), throwsStateError);
    expect(() => client.send('molecule:joined', {}), throwsArgumentError);
    client.leaveRoom('lobby');
    await left.future;
    expect(client.getPresence('lobby'), isEmpty);
    expect(() => client.sendTo('lobby', 'chat', {}), throwsStateError);
    client.disconnect();
    expect(client.state.value, RealtimeState.disconnected);
  });
}
