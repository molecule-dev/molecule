import 'dart:async';
import 'dart:math' show max;

import 'push.dart';

typedef _Payload = Map<String, Object?>;
typedef NotificationCall = Future<_Payload> Function(
  String method, [
  _Payload? options,
]);
typedef NotificationListen = Future<Future<void> Function()> Function(
  String event,
  void Function(_Payload) listener,
);

int numericNotificationId(String id) {
  final parsed = int.tryParse(id);
  if (parsed != null &&
      parsed > 0 &&
      parsed <= 0x7fffffff &&
      RegExp(r'^\d+$').hasMatch(id))
    return parsed;
  var hash = 2166136261;
  for (final unit in id.codeUnits) {
    hash ^= unit;
    // Split multiplication to preserve the low 32 bits on JavaScript targets.
    hash = ((hash * 403) + ((hash & 0xff) << 24)) & 0xffffffff;
  }
  return max(1, hash >>> 1);
}

class CapacitorNotification {
  CapacitorNotification(this.raw);
  final _Payload raw;
  String get id => raw['id'].toString();
  String get title => raw['title'] as String? ?? '';
  String? get body => raw['body'] as String?;
  String? get tag => (raw['tag'] ?? raw['group']) as String?;
  int? get badge => raw['badge'] as int?;
  Object? get data => raw['data'] ?? raw['extra'];
}

/// Use the host PushNotifications plugin's call and listen methods. Local
/// notifications and badge support are optional and independently injectable.
class CapacitorPush implements PushProvider {
  CapacitorPush({
    required this.platform,
    required this.call,
    required this.listen,
    this.local,
    this.channelId,
    this.channelName,
    this.channelDescription,
    this.writeBadge,
    this.readBadge,
    this.onError,
    this.timeout = const Duration(seconds: 15),
  });
  @override
  final PushPlatform platform;
  final NotificationCall call;
  final NotificationListen listen;
  final NotificationCall? local;
  final String? channelId, channelName, channelDescription;
  final Duration timeout;
  final Future<void> Function(int)? writeBadge;
  final Future<int> Function()? readBadge;
  final void Function(Object error)? onError;
  bool _closed = false, _channelReady = false;
  int _badge = 0, _nextId = 1;
  PushToken? _token;
  final _removers = <Future<void> Function()>{};
  Completer<PushToken>? _registration;
  Future<PushToken>? _pending;

  Future<PushPermission> _permissions(String method) async =>
      switch ((await call(method))['receive']) {
        'granted' => PushPermission.granted,
        'denied' => PushPermission.denied,
        'prompt' || 'prompt-with-rationale' => PushPermission.prompt,
        _ => PushPermission.defaultStatus,
      };
  @override
  Future<PushPermission> checkPermission() => _permissions('checkPermissions');
  @override
  Future<PushPermission> requestPermission() =>
      _permissions('requestPermissions');
  @override
  Future<PushToken?> getToken() async => _token;
  @override
  Future<PushToken> register({String? vapidPublicKey}) {
    if (_closed) throw StateError('Push provider disposed');
    return _pending ??= _register().whenComplete(() => _pending = null);
  }

  Future<void> _release(Future<void> Function() remove) async {
    try {
      await remove();
    } catch (e) {
      onError?.call(e);
    }
  }

  Future<PushToken> _register() async {
    final done = Completer<PushToken>();
    _registration = done;
    final cleanup = <Future<void> Function()>[];
    var expired = false;
    Future<void> attach(String event, void Function(_Payload) callback) async {
      final remove = await listen(event, callback);
      if (expired || done.isCompleted) {
        await _release(remove);
      } else {
        cleanup.add(remove);
      }
    }

    Future<void> start() async {
      if (platform == PushPlatform.android &&
          !_channelReady &&
          channelId != null) {
        try {
          await call('createChannel', {
            'id': channelId,
            'name': channelName ?? channelId,
            if (channelDescription != null) 'description': channelDescription,
            'importance': 4,
          });
          _channelReady = true;
        } catch (e) {
          onError?.call(e);
        }
      }
      if (expired || done.isCompleted) return;
      await attach('registration', (data) {
        if (expired || done.isCompleted) return;
        final value = data['value'];
        if (value is! String || value.isEmpty) {
          done.completeError(const FormatException('Missing push token'));
          return;
        }
        done.complete(
          _token = PushToken(
            platform,
            value,
            timestamp: DateTime.now().millisecondsSinceEpoch,
          ),
        );
      });
      if (expired || done.isCompleted) return;
      await attach('registrationError', (error) {
        if (!expired && !done.isCompleted)
          done.completeError(
            StateError(error['error']?.toString() ?? 'Registration failed'),
          );
      });
      if (!expired && !done.isCompleted) await call('register');
    }

    unawaited(
      start().catchError((Object error, StackTrace stack) {
        if (!expired && !done.isCompleted) done.completeError(error, stack);
      }),
    );
    try {
      return await done.future.timeout(timeout);
    } finally {
      expired = true;
      _registration = null;
      await Future.wait(cleanup.map(_release));
    }
  }

  void _cancel() {
    final registration = _registration;
    if (registration != null && !registration.isCompleted)
      registration.completeError(StateError('Registration cancelled'));
  }

  @override
  Future<void> unregister() async {
    _cancel();
    await call('unregister');
    _token = null;
  }

  Future<Future<void> Function()> _watch(
    String event,
    void Function(_Payload) callback,
  ) async {
    if (_closed) throw StateError('Push provider disposed');
    var active = true;
    final remove = await listen(event, (data) {
      if (active && !_closed) callback(data);
    });
    Future<void> unsubscribe() async {
      if (!active) return;
      active = false;
      _removers.remove(unsubscribe);
      await _release(remove);
    }

    if (_closed) {
      await unsubscribe();
    } else {
      _removers.add(unsubscribe);
    }
    return unsubscribe;
  }

  Future<Future<void> Function()> onNotificationReceived(
    void Function(CapacitorNotification, bool foreground) listener,
  ) => _watch(
    'pushNotificationReceived',
    (raw) => listener(CapacitorNotification(raw), true),
  );
  Future<Future<void> Function()> onNotificationAction(
    void Function(CapacitorNotification, String actionId) listener,
  ) => _watch(
    'pushNotificationActionPerformed',
    (raw) => listener(
      CapacitorNotification(_Payload.from(raw['notification'] as Map)),
      raw['actionId'] as String,
    ),
  );
  Future<Future<void> Function()> onTokenChange(
    void Function(PushToken) listener,
  ) => _watch(
    'registration',
    (data) => listener(
      _token = PushToken(
        platform,
        data['value'] as String,
        timestamp: DateTime.now().millisecondsSinceEpoch,
      ),
    ),
  );
  NotificationCall get _local =>
      local ?? (throw UnsupportedError('Local notifications unavailable'));
  Future<String> scheduleLocal({
    String? id,
    required String title,
    String body = '',
    DateTime? at,
    String? repeat,
    _Payload? extra,
    String? sound,
    String? channel,
  }) async {
    final number = numericNotificationId(id ?? (_nextId++).toString());
    await _local('schedule', {
      'notifications': [
        {
          'id': number,
          'title': title,
          'body': body,
          if (extra != null) 'extra': extra,
          if (sound != null) 'sound': sound,
          if (channel != null || channelId != null)
            'channelId': channel ?? channelId,
          if (at != null || repeat != null)
            'schedule': {
              if (at != null) 'at': at.toUtc().toIso8601String(),
              if (repeat != null) 'every': repeat,
            },
        },
      ],
    });
    return number.toString();
  }

  Future<List<CapacitorNotification>> _list(
    NotificationCall fn,
    String method,
  ) async => [
    for (final raw in (await fn(method))['notifications'] as List)
      CapacitorNotification(_Payload.from(raw as Map)),
  ];
  Future<List<CapacitorNotification>> getPendingLocal() =>
      _list(_local, 'getPending');
  Future<List<CapacitorNotification>> getDelivered() =>
      _list(call, 'getDeliveredNotifications');
  Future<void> cancelLocal(String id) async {
    await _local('cancel', {
      'notifications': [
        {'id': numericNotificationId(id)},
      ],
    });
  }

  Future<void> cancelAllLocal() async {
    final pending = await getPendingLocal();
    if (pending.isNotEmpty)
      await _local('cancel', {
        'notifications': [
          for (final n in pending) {'id': n.raw['id']},
        ],
      });
  }

  Future<void> removeDelivered(Iterable<String> ids) async {
    final selected = ids.toSet();
    final matches = [
      for (final entry in await getDelivered())
        if (selected.contains(entry.id)) entry.raw,
    ];
    if (matches.isNotEmpty)
      await call('removeDeliveredNotifications', {'notifications': matches});
  }

  Future<void> removeAllDelivered() async {
    await call('removeAllDeliveredNotifications');
  }

  Future<void> setBadge(int count) async {
    final next = max(count, 0);
    await writeBadge?.call(next);
    _badge = next;
  }

  Future<int> getBadge() async => _badge = await readBadge?.call() ?? _badge;
  Future<void> clearBadge() => setBadge(0);
  Future<void> destroy() async {
    _closed = true;
    _cancel();
    await Future.wait(_removers.toList().map((fn) => fn()));
  }
}
