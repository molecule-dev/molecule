import 'dart:async';
import 'dart:collection';

import 'package:flutter/foundation.dart';
import 'package:molecule_core/molecule_core.dart';
import 'package:socket_io_client/socket_io_client.dart' as io;

import 'telemetry.dart';

const realtimeBond = Bond<RealtimeProvider>('realtime');

enum RealtimeState { connecting, connected, reconnecting, disconnected }

typedef RealtimeEvent = ({String event, Object? data});
typedef RealtimeEventHandler = void Function(Object? data);
typedef PresenceChangeHandler = void Function(
  List<PresenceInfo> members,
  String room,
);
typedef RoomPresence = ({String room, List<PresenceInfo> members});

@immutable
class PresenceInfo {
  const PresenceInfo(this.clientId, {this.metadata});
  final String clientId;
  final Map<String, Object?>? metadata;
  static PresenceInfo? tryParse(Object? data) {
    if (data is! Map || data['clientId'] is! String) return null;
    final metadata = data['metadata'];
    return PresenceInfo(
      data['clientId'] as String,
      metadata: metadata is Map<String, Object?>
          ? Map.unmodifiable(metadata)
          : null,
    );
  }
}

class ConnectionOptions {
  const ConnectionOptions({
    this.auth = const {},
    this.autoReconnect = true,
    this.maxRetries = 10,
    this.reconnectDelay = const Duration(seconds: 1),
  });
  final Map<String, Object?> auth;
  final bool autoReconnect;
  final int maxRetries;
  final Duration reconnectDelay;
}

Future<RealtimeConnection> connectRealtime(
  Uri server, {
  ConnectionOptions options = const ConnectionOptions(),
}) async => getProvider(realtimeBond).connect(
  server,
  auth: options.auth,
  autoReconnect: options.autoReconnect,
  maxRetries: options.maxRetries,
  reconnectDelay: options.reconnectDelay,
);

abstract interface class RealtimeProvider {
  RealtimeConnection connect(
    Uri server, {
    Map<String, Object?> auth,
    bool autoReconnect,
    int maxRetries,
    Duration reconnectDelay,
  });
}

abstract interface class RealtimeConnection {
  ValueListenable<RealtimeState> get state;
  Stream<RealtimeEvent> get events;
  Stream<RoomPresence> get presenceChanges;
  List<PresenceInfo> getPresence(String room);
  Future<void> joinRoom(String room);
  Future<void> leaveRoom(String room);
  void on(String event, RealtimeEventHandler handler);
  void off(String event, [RealtimeEventHandler? handler]);
  VoidCallback onPresenceChange(PresenceChangeHandler handler);
  VoidCallback onStateChange(ValueChanged<RealtimeState> handler);
  VoidCallback onReconnect(VoidCallback handler);
  RealtimeState getState();
  bool isConnected();
  bool wasRecovered();
  void send(String event, Object? data);
  void sendTo(String room, String event, Object? data);
  void disconnect();
}

/// Redacts credentials, tokens, and URL secrets from a realtime denial reason.
String redactRealtimeReason(String reason) {
  final scrubbed = redact({'reason': reason})['reason'];
  return scrubbed is String ? scrubbed : reason;
}

/// Speaks the room and presence protocol of @molecule/api-realtime-socketio.
class SocketIoProvider implements RealtimeProvider {
  const SocketIoProvider({
    this.joinTimeout = const Duration(seconds: 15),
    this.maxBufferSize = 100,
    this.bufferEvents = true,
    this.transports = defaultTransports,
    this.path = '/socket.io',
  });

  /// Default Socket.IO transport preference order (WebSocket first, polling fallback).
  static const List<String> defaultTransports = ['websocket', 'polling'];

  final Duration joinTimeout;
  final int maxBufferSize;
  final bool bufferEvents;
  final List<String> transports;
  final String path;
  @override
  RealtimeConnection connect(
    Uri server, {
    Map<String, Object?> auth = const {},
    bool autoReconnect = true,
    int maxRetries = 10,
    Duration reconnectDelay = const Duration(seconds: 1),
  }) {
    final options = io.OptionBuilder()
        .enableForceNew()
        .disableAutoConnect()
        .setTransports(transports)
        .setPath(path)
        .setAuth(auth);
    final retry = autoReconnect && maxRetries > 0;
    if (retry) {
      options
          .enableReconnection()
          .setReconnectionAttempts(maxRetries)
          .setReconnectionDelay(reconnectDelay.inMilliseconds);
    } else {
      options.disableReconnection();
    }
    return _SocketConnection(
      io.io(
        (server.hasScheme ? server : Uri.base.resolveUri(server)).toString(),
        options.build(),
      ),
      joinTimeout,
      bufferEvents ? maxBufferSize : 0,
      retry,
    );
  }
}

class _SocketConnection implements RealtimeConnection {
  _SocketConnection(this._socket, this._timeout, this._capacity, this._retry) {
    _socket.onConnect((_) {
      if (_closed) return;
      final reconnect = _joinedOnce;
      _joinedOnce = true;
      for (final room in _rooms) {
        _requestJoin(room);
      }
      _flush(null);
      state.value = RealtimeState.connected;
      if (reconnect && !_closed) _reconnects.add(null);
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
    _stopRetryListener = _socket.onReconnectFailed((_) => disconnect());
    _socket.connect();
  }

  late final VoidCallback _stopRetryListener;
  final io.Socket _socket;
  bool _joinedOnce = false;
  final _reconnects = StreamController<void>.broadcast();
  final _subscriptions =
      <String, Map<RealtimeEventHandler, StreamSubscription<RealtimeEvent>>>{};
  final _stateCallbacks = <VoidCallback>{};
  @override
  void on(String event, RealtimeEventHandler handler) {
    if (_closed) throw StateError('Disconnected');
    final handlers = _subscriptions.putIfAbsent(event, () => {});
    handlers.putIfAbsent(
      handler,
      () => events
          .where((item) => item.event == event)
          .listen((item) => handler(item.data)),
    );
  }

  @override
  void off(String event, [RealtimeEventHandler? handler]) {
    final handlers = _subscriptions[event];
    if (handlers == null) return;
    if (handler != null) {
      handlers.remove(handler)?.cancel();
      if (handlers.isNotEmpty) return;
    }
    _subscriptions.remove(event);
    for (final subscription in handlers.values) {
      subscription.cancel();
    }
  }

  @override
  VoidCallback onPresenceChange(PresenceChangeHandler handler) {
    final subscription = presenceChanges.listen(
      (event) => handler(event.members, event.room),
    );
    return () => subscription.cancel();
  }

  @override
  VoidCallback onReconnect(VoidCallback handler) {
    final subscription = _reconnects.stream.listen((_) => handler());
    return () => subscription.cancel();
  }

  @override
  VoidCallback onStateChange(ValueChanged<RealtimeState> handler) {
    if (_closed) throw StateError('Disconnected');
    void notify() => handler(state.value);
    state.addListener(notify);
    _stateCallbacks.add(notify);
    return () {
      _stateCallbacks.remove(notify);
      state.removeListener(notify);
    };
  }

  @override
  bool isConnected() => state.value == RealtimeState.connected;
  @override
  bool wasRecovered() => _socket.recovered;
  @override
  RealtimeState getState() => state.value;

  final Duration _timeout;
  final int _capacity;
  final bool _retry;
  final _events = StreamController<RealtimeEvent>.broadcast();
  final _presence = StreamController<RoomPresence>.broadcast();
  final _members = <String, List<PresenceInfo>>{};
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
  List<PresenceInfo> getPresence(String room) => _members[room] ?? const [];

  void _update(String room, List<PresenceInfo> members) {
    final snapshot = List<PresenceInfo>.unmodifiable(members);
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
        final rawReason = data['reason'];
        final message = rawReason is String && rawReason.isNotEmpty
            ? redactRealtimeReason(rawReason)
            : 'Join denied for room "$room"';
        _forget(room, StateError(message));
      case 'molecule:left':
        _forget(room, StateError('Room unavailable'));
      case 'molecule:presence':
        final members = data['presence'];
        _update(
          room,
          members is List
              ? members
                    .map(PresenceInfo.tryParse)
                    .whereType<PresenceInfo>()
                    .toList()
              : const [],
        );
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
  Future<void> leaveRoom(String room) async {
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
      if (_queue.length >= _capacity) return;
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
    for (final event in _subscriptions.keys.toList()) {
      off(event);
    }
    for (final callback in _stateCallbacks) {
      state.removeListener(callback);
    }
    _stateCallbacks.clear();
    _stopRetryListener();
    _socket.dispose();
    _reconnects.close();
    _events.close();
    _presence.close();
  }
}
