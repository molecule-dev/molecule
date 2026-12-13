import 'dart:async';
import 'dart:ui';

import 'package:flutter_test/flutter_test.dart';
import 'package:molecule_device/molecule_device.dart';

class Proxy implements CapacitorPlugin {
  final calls = <(String, Map<String, Object?>?)>[];
  FutureOr<Map<String, Object?>> Function(String, Map<String, Object?>?)?
  handler;
  @override
  Future<Map<String, Object?>> call(
    String method, [
    Map<String, Object?>? arguments,
  ]) async {
    calls.add((method, arguments));
    return await handler?.call(method, arguments) ?? {};
  }
}

void main() {
  test('Capacitor haptics maps all styles, guarantees selection cleanup and times patterns', () async {
    final plugin = Proxy();
    final delays = <Duration>[];
    final h = CapacitorHaptics(plugin, pause: (d) async => delays.add(d));
    for (final style in ImpactStyle.values) {
      await h.impact(style);
    }
    expect(plugin.calls.map((c) => c.$2?['style']), [
      'LIGHT',
      'MEDIUM',
      'HEAVY',
      'HEAVY',
      'LIGHT',
    ]);
    await h.notification(HapticNotification.warning);
    expect(pair(plugin.calls.last), [
      'notification',
      {'type': 'WARNING'},
    ]);
    await h.vibrate();
    expect(pair(plugin.calls.last), [
      'vibrate',
      {'duration': 300},
    ]);
    await h.playPattern(HapticPatterns.doubleTap);
    expect(delays, [const Duration(milliseconds: 100)]);
    expect((await h.getCapabilities()).customPatterns, isTrue);
    plugin.handler = (method, _) =>
        method == 'selectionChanged' ? throw StateError('cancelled') : {};
    await expectLater(h.selection(), throwsStateError);
    expect(plugin.calls.reversed.take(3).map((c) => c.$1), [
      'selectionEnd',
      'selectionChanged',
      'selectionStart',
    ]);
    final vibrations = <List<int>>[];
    final web = CapacitorHaptics(null, webVibrate: vibrations.add);
    await web.impact(ImpactStyle.soft);
    await web.notification(HapticNotification.error);
    await web.selection();
    expect(vibrations, [
      [10],
      [40, 30, 40],
      [8],
    ]);
    expect(await CapacitorHaptics(null).isSupported(), isFalse);
  });
  test('Capacitor splash applies timing overrides and ignores stale transitions and failed hides', () async {
    final plugin = Proxy();
    final splash = CapacitorSplash(plugin);
    addTearDown(splash.dispose);
    splash.configure(
      const SplashConfig(autoHide: false, duration: Duration(seconds: 1)),
    );
    final pending = Completer<Map<String, Object?>>();
    plugin.handler = (method, _) => method == 'show' ? pending.future : {};
    final first = splash.show(fadeIn: const Duration(milliseconds: 90));
    expect(splash.animating, isTrue);
    expect(pair(plugin.calls.first), [
      'show',
      {
        'autoHide': false,
        'showDuration': 1000,
        'fadeInDuration': 90,
        'fadeOutDuration': 200,
      },
    ]);
    await splash.hide();
    pending.complete({});
    await first;
    expect(splash.visible, isFalse);
    await splash.show();
    plugin.handler = (_, _) => throw StateError('failed');
    await expectLater(splash.hide(), throwsStateError);
    expect(splash.visible, isTrue);
    expect(splash.animating, isFalse);
    expect(splash.capabilities.dynamicBackground, isFalse);
  });
  test('Capacitor status bar inverts background styles, refreshes state and retains successful changes', () async {
    final plugin = Proxy();
    final bar = CapacitorStatusBar(
      plugin,
      platform: 'ios',
      initial: (
        visible: true,
        background: const Color(0xff000000),
        style: Brightness.dark,
        overlay: false,
        height: 0,
      ),
    );
    addTearDown(bar.dispose);
    await bar.configure(
      visible: false,
      style: Brightness.light,
      animation: BarAnimation.slide,
      overlay: true,
      background: const Color(0xff012345),
    );
    expect(plugin.calls.map(pair), [
      [
        'setBackgroundColor',
        {'color': '#012345'},
      ],
      [
        'setStyle',
        {'style': 'DARK'},
      ],
      [
        'hide',
        {'animation': 'SLIDE'},
      ],
      [
        'setOverlaysWebView',
        {'overlay': true},
      ],
    ]);
    expect(bar.capabilities.supportsAnimation, isTrue);
    expect(bar.capabilities.canSetBackgroundColor, isFalse);
    plugin.handler = (_, _) => {
      'visible': true,
      'style': 'LIGHT',
      'color': '#123456',
      'overlays': false,
    };
    await bar.refresh();
    expect(bar.state, (
      visible: true,
      background: const Color(0xff123456),
      style: Brightness.dark,
      overlay: false,
      height: 0.0,
    ));
    plugin.handler = (method, _) =>
        method == 'hide' ? throw StateError('failed') : {};
    await expectLater(
      bar.configure(style: Brightness.light, visible: false),
      throwsStateError,
    );
    expect(bar.state.visible, isTrue);
    expect(bar.state.style, Brightness.light);
  });
  test('Capacitor badge uses atomic native counters, permission states and ordered browser fallback', () async {
    final plugin = Proxy();
    var n = 0;
    plugin.handler = (method, args) => switch (method) {
      'get' => {'count': n},
      'increase' => {'count': ++n},
      'decrease' => {'count': --n},
      'clear' => {'count': n = 0},
      'set' => {'count': n = args!['count'] as int},
      'checkPermissions' => {'display': 'prompt-with-rationale'},
      'requestPermissions' => {'display': 'granted'},
      'isSupported' => {'isSupported': true},
      _ => throw StateError(method),
    };
    final badge = CapacitorBadge(plugin);
    expect(
      await Future.wait([
        badge.increment(),
        badge.increment(),
        badge.decrement(),
        badge.decrement(),
        badge.increment(5),
        badge.decrement(10),
      ]),
      [1, 2, 1, 0, 5, 0],
    );
    expect(
      plugin.calls.map((c) => c.$1),
      containsAll(['increase', 'decrease', 'clear', 'set']),
    );
    expect(await badge.getPermissionStatus(), BadgePermission.prompt);
    expect(await badge.requestPermission(), BadgePermission.granted);
    expect(await badge.getState(), (
      count: 0,
      supported: true,
      permissionGranted: false,
    ));
    expect((await badge.getCapabilities()).requiresPermission, isTrue);
    final updates = <int>[];
    final web = CapacitorBadge(null, webBadge: (n) async => updates.add(n));
    await Future.wait([web.increment(3), web.decrement(), web.clear()]);
    expect(updates, [3, 2, 0]);
    expect(await web.getPermissionStatus(), BadgePermission.granted);
    expect(
      await CapacitorBadge(null).getPermissionStatus(),
      BadgePermission.unsupported,
    );
  });
}

List<Object?> pair((String, Map<String, Object?>?) call) => [call.$1, call.$2];
