import 'dart:async';
import 'dart:convert';
import 'dart:js_interop';
import 'dart:js_interop_unsafe';

import 'package:web/web.dart' as web;

import 'src/push.dart';

/// Uses the application's existing service worker in the current scope.
class WebPush implements PushProvider {
  final _tokens = StreamController<PushToken?>.broadcast();
  Stream<PushToken?> get tokens => _tokens.stream;
  final _pending = <String, Timer>{};
  Iterable<String> get pending => List.unmodifiable(_pending.keys);
  @override
  PushPlatform get platform => PushPlatform.web;
  PushPermission _permission(String value) => switch (value) {
    'granted' => PushPermission.granted,
    'denied' => PushPermission.denied,
    _ => PushPermission.prompt,
  };
  bool get supportsNotifications => globalContext.has("Notification");
  @override
  Future<PushPermission> checkPermission() async => supportsNotifications
      ? _permission(web.Notification.permission)
      : PushPermission.denied;
  @override
  Future<PushPermission> requestPermission() async => supportsNotifications
      ? _permission((await web.Notification.requestPermission().toDart).toDart)
      : PushPermission.denied;
  Future<web.ServiceWorkerRegistration?> get _worker async =>
      !web.window.navigator.has("serviceWorker")
      ? null
      : web.window.navigator.serviceWorker.getRegistration().toDart;
  Future<web.PushSubscription?> _subscription() async {
    final worker = await _worker;
    return worker?.pushManager.getSubscription().toDart;
  }

  PushToken _token(web.PushSubscription sub) =>
      PushToken(platform, jsonEncode(sub.toJSON().dartify()));
  @override
  Future<PushToken> register({String? vapidPublicKey}) async {
    final worker = await _worker;
    if (worker == null)
      throw StateError('Register a service worker before subscribing');
    final options = web.PushSubscriptionOptionsInit(userVisibleOnly: true);
    if (vapidPublicKey != null)
      options.applicationServerKey = base64Url
          .decode(base64Url.normalize(vapidPublicKey))
          .toJS;
    final result = _token(await worker.pushManager.subscribe(options).toDart);
    _tokens.add(result);
    return result;
  }

  @override
  Future<PushToken?> getToken() async {
    final sub = await _subscription();
    return sub == null ? null : _token(sub);
  }

  @override
  Future<void> unregister() async {
    final sub = await _subscription();
    if (sub != null) await sub.unsubscribe().toDart;
    _tokens.add(null);
  }

  Future<void> scheduleLocal(
    String id,
    String title, {
    String body = '',
    DateTime? at,
    Map<String, Object?> data = const {},
    void Function(Object)? onError,
  }) async {
    if (await checkPermission() != PushPermission.granted)
      throw PushFailure.permissionDenied;
    final worker = await _worker;
    if (worker == null) throw StateError('Missing worker');
    cancelLocal(id);
    Future<void> show() async {
      _pending.remove(id);
      await worker
          .showNotification(
            title,
            web.NotificationOptions(body: body, tag: id, data: data.jsify()),
          )
          .toDart;
    }

    final delay = at?.difference(DateTime.now()) ?? Duration.zero;
    if (delay <= Duration.zero) {
      await show();
      return;
    }
    _pending[id] = Timer(delay, () async {
      try {
        await show();
      } catch (e) {
        if (onError == null) rethrow;
        onError(e);
      }
    });
  }

  void cancelLocal(String id) => _pending.remove(id)?.cancel();
  void cancelAllLocal() {
    for (final timer in _pending.values) {
      timer.cancel();
    }
    _pending.clear();
  }

  Future<List<web.Notification>> delivered() async {
    final worker = await _worker;
    if (worker == null) return [];
    return (await worker.getNotifications().toDart).toDart;
  }

  Future<void> removeDelivered([Set<String>? ids]) async {
    for (final notification in await delivered()) {
      if (ids == null || ids.contains(notification.tag)) notification.close();
    }
  }

  Future<void> setBadge(int count) async {
    final nav = web.window.navigator;
    if (!nav.has(count > 0 ? 'setAppBadge' : 'clearAppBadge')) return;
    await (count > 0 ? nav.setAppBadge(count) : nav.clearAppBadge()).toDart;
  }

  void dispose() {
    cancelAllLocal();
    _tokens.close();
  }
}
