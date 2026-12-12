import 'dart:async';
import 'dart:collection';

import 'package:flutter/foundation.dart';
import 'package:molecule_core/molecule_core.dart';
import 'package:socket_io_client/socket_io_client.dart' as io;

const realtimeBond = Bond<RealtimeProvider>('realtime');

enum RealtimeState { connecting, connected, reconnecting, disconnected }

typedef RealtimeEvent = ({String event, Object? data});
typedef RoomPresence = ({String room, List<Map<String, Object?>> members});

abstract interface class RealtimeProvider {
  RealtimeConnection connect(
    Uri server, {
    Map<String, Object?> auth,
    int retries,
    Duration reconnectDelay,
  });
}

abstract interface class RealtimeConnection {
  ValueListenable<RealtimeState> get state;
  Stream<RealtimeEvent> get events;
  Stream<RoomPresence> get presenceChanges;
  List<Map<String, Object?>> getPresence(String room);
  Future<void> joinRoom(String room);
  void leaveRoom(String room);
  void send(String event, Object? data);
  void sendTo(String room, String event, Object? data);
  void disconnect();
}

/// Speaks the room and presence protocol of @molecule/api-realtime-socketio.
class SocketIoProvider implements RealtimeProvider {
  const SocketIoProvider({
    this.joinTimeout = const Duration(seconds: 15),
    this.maxBufferSize = 100,
  });
  final Duration joinTimeout;
  final int maxBufferSize;
  @override
  RealtimeConnection connect(
    Uri server, {
    Map<String, Object?> auth = const {},
    int retries = 10,
    Duration reconnectDelay = const Duration(seconds: 1),
  }) {
    final options = io.OptionBuilder()
        .enableForceNew()
        .disableAutoConnect()
        .setTransports(['websocket'])
        .setAuth(auth);
    if (retries > 0) {
      options
          .enableReconnection()
          .setReconnectionAttempts(retries)
          .setReconnectionDelay(reconnectDelay.inMilliseconds);
    } else {
      options.disableReconnection();
    }
    return _SocketConnection(
      io.io(server.toString(), options.build()),
      joinTimeout,
      maxBufferSize,
      retries > 0,
    );
  }
}

class _SocketConnection implements RealtimeConnection {
  _SocketConnection(this._socket, this._timeout, this._capacity, this._retry) {
    _socket.onConnect((_) {
      state.value = RealtimeState.connected;
      for (final room in _rooms) {
        _requestJoin(room);
      }
      _flush(null);
    });
    _socket.onAny(_receive);
    _socket.onDisconnect((reason) {
      _confirmed.clear();
      for (final room in _members.keys.toList()) {
        _update(room, const []);
      }
      if (_retry && reason != 'io server disconnect' && !_closed) {
        state.value = RealtimeState.reconnecting;
      } else {
        disconnect();
      }
    });
    _socket.onConnectError((_) {
      if (!_retry) disconnect();
    });
    _socket.onReconnectFailed((_) => disconnect());
    _socket.connect();
  }

  final io.Socket _socket;
  final Duration _timeout;
  final int _capacity;
  final bool _retry;
  final _events = StreamController<RealtimeEvent>.broadcast();
  final _presence = StreamController<RoomPresence>.broadcast();
  final _members = <String, List<Map<String, Object?>>>{};
  final _rooms = <String>{};
  final _confirmed = <String>{};
  final _pending = <String, Completer<void>>{};
  final _timers = <String, Timer>{};
  final _queue = Queue<({String? room, String event, Object? data})>();
  bool _closed = false;

  @override
  final ValueNotifier<RealtimeState> state = ValueNotifier(
    RealtimeState.connecting,
  );
  @override
  Stream<RealtimeEvent> get events => _events.stream;
  @override
  Stream<RoomPresence> get presenceChanges => _presence.stream;
  @override
  List<Map<String, Object?>> getPresence(String room) =>
      _members[room] ?? const [];

  void _update(String room, List<Map<String, Object?>> members) {
    final snapshot = List<Map<String, Object?>>.unmodifiable(members);
    if (snapshot.isEmpty) {
      _members.remove(room);
    } else {
      _members[room] = snapshot;
    }
    _presence.add((room: room, members: snapshot));
  }

  void _receive(String event, [Object? data]) {
    if (_closed) return;
    if (!event.startsWith('molecule:')) {
      _events.add((event: event, data: data));
      return;
    }
    if (data is! Map || data['room'] is! String) return;
    final room = data['room'] as String;
    if (!_rooms.contains(room)) return;
    switch (event) {
      case 'molecule:joined':
        _timers.remove(room)?.cancel();
        _confirmed.add(room);
        _pending.remove(room)?.complete();
        _flush(room);
      case 'molecule:join-denied':
      case 'molecule:left':
        _forget(room, StateError('Room unavailable'));
      case 'molecule:presence':
        final members = data['presence'];
        if (members is List)
          _update(room, [
            for (final item in members.whereType<Map<String, Object?>>())
              Map.unmodifiable(item),
          ]);
    }
  }

  void _requestJoin(String room) {
    _socket.emit('molecule:join', {'room': room});
  }

  @override
  Future<void> joinRoom(String room) {
    if (_closed) return Future.error(StateError('Disconnected'));
    if (_confirmed.contains(room)) return Future.value();
    final pending = _pending[room];
    if (pending != null) return pending.future;
    final completer = _pending[room] = Completer<void>();
    _timers[room] = Timer(_timeout, () {
      _forget(room, TimeoutException('Room join timed out'));
      if (_socket.connected) _socket.emit('molecule:leave', {'room': room});
    });
    if (_rooms.add(room) && _socket.connected) _requestJoin(room);
    return completer.future;
  }

  void _forget(String room, Object reason) {
    _rooms.remove(room);
    _confirmed.remove(room);
    _timers.remove(room)?.cancel();
    _pending.remove(room)?.completeError(reason);
    _queue.removeWhere((item) => item.room == room);
    if (_members.containsKey(room)) _update(room, const []);
  }

  @override
  void leaveRoom(String room) {
    if (!_rooms.contains(room)) return;
    _forget(room, StateError('Left room'));
    if (_socket.connected) _socket.emit('molecule:leave', {'room': room});
  }

  void _flush(String? room) {
    final messages = _queue.where((item) => item.room == room).toList();
    _queue.removeWhere((item) => item.room == room);
    for (final item in messages) {
      _send(item.room, item.event, item.data);
    }
  }

  void _send(String? room, String event, Object? data) {
    if (_closed) throw StateError('Disconnected');
    if (event.startsWith('molecule:'))
      throw ArgumentError.value(event, 'event');
    if (room != null && !_rooms.contains(room))
      throw StateError('Join room before sending');
    if (!_socket.connected || room != null && !_confirmed.contains(room)) {
      if (_queue.length >= _capacity) throw StateError('Realtime queue full');
      _queue.add((room: room, event: event, data: data));
    } else if (room == null) {
      _socket.emit(event, data);
    } else {
      _socket.emit('molecule:room-send', {
        'room': room,
        'event': event,
        'data': data,
      });
    }
  }

  @override
  void send(String event, Object? data) => _send(null, event, data);
  @override
  void sendTo(String room, String event, Object? data) =>
      _send(room, event, data);

  @override
  void disconnect() {
    if (_closed) return;
    _closed = true;
    for (final room in _rooms.toList()) {
      _forget(room, StateError('Disconnected'));
    }
    _queue.clear();
    state.value = RealtimeState.disconnected;
    _socket.dispose();
    _events.close();
    _presence.close();
  }
}
