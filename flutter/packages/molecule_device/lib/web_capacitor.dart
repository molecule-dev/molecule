import 'dart:js_interop';
import 'dart:js_interop_unsafe';

import 'package:web/web.dart' as web;

import 'src/capacitor.dart';

/// Accepts either an imported plugin proxy or one registered by the host.
class BrowserCapacitorPlugin implements CapacitorEvents {
  BrowserCapacitorPlugin(this.proxy);
  final JSObject proxy;
  @override
  Future<RemovePluginListener> listen(
    String event,
    void Function(Map<String, Object?> payload) receive,
  ) async {
    final handler = (([JSAny? raw]) {
      final data = raw?.dartify();
      receive(data == null ? {} : Map<String, Object?>.from(data as Map));
    }).toJS;
    final handle = await proxy
        .callMethod<JSPromise<JSObject>>(
          'addListener'.toJS,
          event.toJS,
          handler,
        )
        .toDart;
    return () async {
      await handle.callMethod<JSPromise<JSAny?>>('remove'.toJS).toDart;
    };
  }

  static BrowserCapacitorPlugin? find(String name) {
    final capacitor = globalContext['Capacitor'] as JSObject?;
    final plugins = capacitor?['Plugins'] as JSObject?;
    final plugin = plugins?[name] as JSObject?;
    return plugin == null ? null : BrowserCapacitorPlugin(plugin);
  }

  @override
  Future<Map<String, Object?>> call(
    String method, [
    Map<String, Object?>? arguments,
  ]) async {
    final promise = arguments == null
        ? proxy.callMethod<JSPromise<JSAny?>>(method.toJS)
        : proxy.callMethod<JSPromise<JSAny?>>(method.toJS, arguments.jsify());
    final result = (await promise.toDart)?.dartify();
    return result == null ? {} : Map<String, Object?>.from(result as Map);
  }
}

CapacitorHaptics browserHaptics() {
  final nav = web.window.navigator;
  return CapacitorHaptics(
    BrowserCapacitorPlugin.find('Haptics'),
    webVibrate: nav.has('vibrate')
        ? (pattern) => nav.callMethod('vibrate'.toJS, pattern.jsify())
        : null,
  );
}

CapacitorBadge browserBadge() {
  final nav = web.window.navigator;
  return CapacitorBadge(
    BrowserCapacitorPlugin.find('Badge'),
    webBadge: nav.has('setAppBadge')
        ? (n) async {
            if (n == 0 && nav.has('clearAppBadge')) {
              await nav
                  .callMethod<JSPromise<JSAny?>>('clearAppBadge'.toJS)
                  .toDart;
            } else {
              await nav
                  .callMethod<JSPromise<JSAny?>>('setAppBadge'.toJS, n.toJS)
                  .toDart;
            }
          }
        : null,
  );
}

Future<CapacitorShare> browserShare() {
  final nav = web.window.navigator;
  return CapacitorShare.open(
    BrowserCapacitorPlugin.find('Share'),
    webShare: nav.has('share')
        ? (data) async {
            await nav
                .callMethod<JSPromise<JSAny?>>('share'.toJS, data.jsify())
                .toDart;
          }
        : null,
  );
}
