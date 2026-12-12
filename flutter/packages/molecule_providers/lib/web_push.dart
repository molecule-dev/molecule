import 'dart:async';
import 'dart:convert';
import 'dart:js_interop';
import 'dart:js_interop_unsafe';

import 'package:flutter/foundation.dart';
import 'package:web/web.dart' as web;

import 'src/push.dart';

/// Uses the application's existing service worker in the current scope.
class WebPush extends PushProviderBase {
  WebPush({this.vapidPublicKey});

  final String? vapidPublicKey;
  final _tokens = StreamController<PushToken?>.broadcast();
  Stream<PushToken?> get tokens => _tokens.stream;
  final _pendingTimers = <String, Timer>{};
  final _pendingOptions = <String, LocalNotificationOptions>{};
  final _receivedListeners = <NotificationReceivedListener>{};
  final _actionListeners = <NotificationActionListener>{};
  final _tokenListeners = <TokenChangeListener>{};
  PushToken? _currentToken;
  int _badgeCount = 0;
  int _nextLocalId = 1;

  Iterable<String> get pending => List.unmodifiable(_pendingTimers.keys);

  @override
  PushPlatform get platform => PushPlatform.web;

  PushPermission _permission(String value) => switch (value) {
    'granted' => PushPermission.granted,
    'denied' => PushPermission.denied,
    'default' => PushPermission.defaultStatus,
    _ => PushPermission.prompt,
  };

  bool get supportsNotifications => globalContext.has('Notification');

  @override
  Future<PushPermission> checkPermission() async => supportsNotifications
      ? _permission(web.Notification.permission)
      : PushPermission.denied;

  @override
  Future<PushPermission> requestPermission() async => supportsNotifications
      ? _permission((await web.Notification.requestPermission().toDart).toDart)
      : PushPermission.denied;

  Future<web.ServiceWorkerRegistration?> get _worker async {
    if (!web.window.navigator.has('serviceWorker')) return null;
    final existing = await web.window.navigator.serviceWorker
        .getRegistration()
        .toDart;
    if (existing == null) return null;
    return web.window.navigator.serviceWorker.ready.toDart;
  }

  Future<web.PushSubscription?> _subscription() async {
    final worker = await _worker;
    return worker?.pushManager.getSubscription().toDart;
  }

  PushToken _token(web.PushSubscription sub) => PushToken(
    platform,
    jsonEncode(sub.toJSON().dartify()),
    timestamp: DateTime.now().millisecondsSinceEpoch,
  );

  @override
  Future<PushToken> register({String? vapidPublicKey}) async {
    final worker = await _worker;
    if (worker == null) {
      throw StateError('Register a service worker before subscribing');
    }
    final options = web.PushSubscriptionOptionsInit(userVisibleOnly: true);
    final key = vapidPublicKey ?? this.vapidPublicKey;
    if (key != null && key.isNotEmpty) {
      options.applicationServerKey = base64Url
          .decode(base64Url.normalize(key))
          .toJS;
    }
    final result = _token(await worker.pushManager.subscribe(options).toDart);
    _currentToken = result;
    _tokens.add(result);
    for (final listener in _tokenListeners.toList()) {
      listener(result);
    }
    return result;
  }

  @override
  Future<PushToken?> getToken() async {
    if (_currentToken != null) return _currentToken;
    final sub = await _subscription();
    if (sub == null) return null;
    return _currentToken = _token(sub);
  }

  @override
  Future<void> unregister() async {
    final sub = await _subscription();
    if (sub != null) await sub.unsubscribe().toDart;
    _currentToken = null;
    _tokens.add(null);
  }

  @override
  VoidCallback onNotificationReceived(NotificationReceivedListener listener) {
    _receivedListeners.add(listener);
    return () => _receivedListeners.remove(listener);
  }

  @override
  VoidCallback onNotificationAction(NotificationActionListener listener) {
    _actionListeners.add(listener);
    return () => _actionListeners.remove(listener);
  }

  @override
  VoidCallback onTokenChange(TokenChangeListener listener) {
    _tokenListeners.add(listener);
    return () => _tokenListeners.remove(listener);
  }

  /// Emits a foreground notification event to registered listeners.
  void dispatchReceived(
    PushNotification notification, {
    bool foreground = true,
  }) {
    final event = NotificationReceivedEvent(
      notification: notification,
      foreground: foreground,
    );
    for (final listener in _receivedListeners.toList()) {
      listener(event);
    }
  }

  /// Emits a notification tap/action event to registered listeners.
  void dispatchAction(PushNotification notification, {String? actionId}) {
    final event = NotificationActionEvent(
      notification: notification,
      actionId: actionId,
    );
    for (final listener in _actionListeners.toList()) {
      listener(event);
    }
  }

  @override
  Future<String> scheduleLocal(
    LocalNotificationOptions options, {
    void Function(Object)? onError,
  }) async {
    if (await checkPermission() != PushPermission.granted) {
      throw PushFailure.permissionDenied;
    }
    final worker = await _worker;
    if (worker == null) throw StateError('Missing worker');
    final id = options.id ?? 'web-local-${_nextLocalId++}';
    await cancelLocal(id);

    Future<void> show() async {
      _pendingTimers.remove(id);
      _pendingOptions.remove(id);
      await worker
          .showNotification(
            options.title,
            web.NotificationOptions(
              body: options.body ?? '',
              tag: id,
              data: <String, Object?>{'id': id, ...?options.extra}.jsify(),
            ),
          )
          .toDart;
    }

    final delay = options.at?.difference(DateTime.now()) ?? Duration.zero;
    if (delay <= Duration.zero) {
      await show();
      return id;
    }
    _pendingOptions[id] = LocalNotificationOptions(
      id: id,
      title: options.title,
      body: options.body,
      at: options.at,
      repeat: options.repeat,
      extra: options.extra,
      sound: options.sound,
      badge: options.badge,
      channelId: options.channelId,
      actions: options.actions,
    );
    _pendingTimers[id] = Timer(delay, () async {
      try {
        await show();
      } catch (e) {
        if (onError == null) rethrow;
        onError(e);
      }
    });
    return id;
  }

  @override
  Future<void> cancelLocal(String id) async {
    _pendingTimers.remove(id)?.cancel();
    _pendingOptions.remove(id);
  }

  @override
  Future<void> cancelAllLocal() async {
    for (final timer in _pendingTimers.values) {
      timer.cancel();
    }
    _pendingTimers.clear();
    _pendingOptions.clear();
  }

  @override
  Future<List<LocalNotificationOptions>> getPendingLocal() async =>
      List<LocalNotificationOptions>.unmodifiable(_pendingOptions.values);

  Future<List<web.Notification>> delivered() async {
    final worker = await _worker;
    if (worker == null) return [];
    return (await worker.getNotifications().toDart).toDart;
  }

  @override
  Future<List<PushNotification>> getDelivered() async {
    final items = await delivered();
    return [
      for (final n in items)
        PushNotification(
          id: n.tag.isNotEmpty ? n.tag : n.title,
          title: n.title,
          body: n.body.isEmpty ? null : n.body,
          icon: n.icon.isEmpty ? null : n.icon,
          tag: n.tag.isEmpty ? null : n.tag,
          data: switch (n.data.dartify()) {
            Map raw => {
              for (final entry in raw.entries)
                entry.key.toString(): entry.value,
            },
            _ => null,
          },
        ),
    ];
  }

  @override
  Future<void> removeDelivered(List<String> ids) async {
    final selected = ids.toSet();
    for (final notification in await delivered()) {
      if (selected.contains(notification.tag)) notification.close();
    }
  }

  @override
  Future<void> removeAllDelivered() async {
    for (final notification in await delivered()) {
      notification.close();
    }
  }

  @override
  Future<void> setBadge(int count) async {
    final normalized = count < 0 ? 0 : count;
    _badgeCount = normalized;
    final nav = web.window.navigator;
    if (!nav.has(normalized > 0 ? 'setAppBadge' : 'clearAppBadge')) return;
    await (normalized > 0 ? nav.setAppBadge(normalized) : nav.clearAppBadge())
        .toDart;
  }

  @override
  Future<int> getBadge() async => _badgeCount;

  @override
  Future<void> clearBadge() => setBadge(0);

  @override
  void destroy() => dispose();

  void dispose() {
    unawaited(cancelAllLocal());
    _receivedListeners.clear();
    _actionListeners.clear();
    _tokenListeners.clear();
    if (!_tokens.isClosed) {
      unawaited(_tokens.close());
    }
  }
}
