import 'dart:async';

import 'package:flutter/foundation.dart';
import 'package:flutter/widgets.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:molecule_core/molecule_core.dart';
import 'package:molecule_device/molecule_device.dart';

class _Push implements PushRegistration {
  final gate = Completer<void>();
  int calls = 0;
  @override
  Future<void> register() {
    calls++;
    return gate.future;
  }
}

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();
  tearDown(() {
    reset();
    resetPlatformCache();
    debugDefaultTargetPlatformOverride = null;
  });
  test('platform classification covers web, mobile and desktops, cache and fallback dispatch', () {
    for (final target in TargetPlatform.values) {
      final p = PlatformInfo(detectPlatform(target: target, web: false));
      expect(p.isWeb, isFalse);
      expect(p.isNative, isTrue);
      expect(
        p.isMobile,
        [TargetPlatform.iOS, TargetPlatform.android].contains(target),
      );
      expect(
        p.isDesktop,
        [
          TargetPlatform.linux,
          TargetPlatform.macOS,
          TargetPlatform.windows,
        ].contains(target),
      );
      expect(detectPlatform(target: target, web: true), AppPlatform.web);
    }
    expect(const PlatformInfo(AppPlatform.web).isNative, isFalse);
    debugDefaultTargetPlatformOverride = TargetPlatform.iOS;
    final original = platform();
    expect(original.platform, AppPlatform.ios);
    expect(isPlatform([AppPlatform.ios, AppPlatform.android]), isTrue);
    expect(onPlatform({AppPlatform.ios: () => 1}, fallback: () => 2), 1);
    debugDefaultTargetPlatformOverride = TargetPlatform.linux;
    expect(onPlatform({AppPlatform.ios: () => 1}, fallback: () => 2), 2);
    expect(platform(), same(original));
    resetPlatformCache();
    expect(platform().platform, AppPlatform.linux);
  });
  test('startup waits for device and bonded push, routes cold and warm links, releases listeners', () async {
    final lifecycle = FlutterLifecycle(
      network: PlatformDevice(),
      launch: LaunchInfo(coldStart: true, url: Uri.parse('/first')),
    );
    addTearDown(lifecycle.destroy);
    bond(lifecycleBond, lifecycle);
    final push = _Push();
    bond(pushRegistrationBond, push);
    final seen = <Uri>[];
    final states = <StartupState>[];
    final device = Completer<void>();
    final order = <String>[];
    final app = PlatformApp(
      enablePush: true,
      onDeepLink: seen.add,
      waitForDevice: () => device.future,
      whenReady: () => order.add('option'),
    );
    final stop = app.subscribe(states.add);
    app.onReady(() => order.add('listener'));
    app.onReady(() => order.add('removed'))();
    final ready = app.initialize();
    expect(app.initialize(), same(ready));
    expect(app.state.deviceReady, isFalse);
    device.complete();
    await Future<void>.delayed(Duration.zero);
    expect(push.calls, 1);
    expect(app.isReady, isFalse);
    expect(states.single.deviceReady, isTrue);
    expect(seen, [Uri.parse('/first')]);
    push.gate.complete();
    await ready;
    expect(states.map((x) => x.pushReady), [false, true, true]);
    expect(app.isReady, isTrue);
    app.onReady(() => order.add('late'));
    expect(order, ['listener', 'option', 'late']);
    Future<void> open(String path) async {
      await lifecycle.didPushRouteInformation(
        RouteInformation(uri: Uri.parse(path)),
      );
      await Future<void>.delayed(Duration.zero);
    }

    await open('/second');
    stop();
    app.destroy();
    await open('/ignored');
    expect(seen.map((x) => x.path), ['/first', '/second']);
  });
  test('startup reports optional failures separately from fatal errors and ignores late completions', () async {
    final warnings = <Object>[];
    final app = PlatformApp(
      enablePush: true,
      onDeepLink: (_) {},
      onWarning: warnings.add,
    );
    await app.initialize();
    expect(warnings, hasLength(2));
    expect(app.state.pushReady, isTrue);
    expect(app.isReady, isTrue);
    app.destroy();
    final failure = StateError('device');
    final bad = PlatformApp(waitForDevice: () => throw failure);
    await expectLater(bad.initialize(), throwsA(same(failure)));
    expect(bad.state.error, same(failure));
    expect(bad.isReady, isFalse);
    bad.destroy();
    final pending = Completer<void>();
    final lateApp = PlatformApp(registerPush: () => pending.future);
    final result = lateApp.initialize();
    await Future<void>.delayed(Duration.zero);
    lateApp.destroy();
    pending.complete();
    await result;
    expect(lateApp.isReady, isFalse);
    expect(lateApp.initialize, throwsStateError);
  });
}
