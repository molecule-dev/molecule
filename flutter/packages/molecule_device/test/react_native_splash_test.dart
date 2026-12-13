import 'dart:async';

import 'package:flutter_test/flutter_test.dart';
import 'package:molecule_core/molecule_core.dart';
import 'package:molecule_device/molecule_device.dart';

class _FakeRnSplash implements ReactNativeSplashBridge {
  int preventCalls = 0;
  int hideCalls = 0;
  bool failPrevent = false;
  bool failHide = false;
  Completer<bool>? hideGate;

  @override
  Future<bool> preventAutoHideAsync() async {
    preventCalls++;
    if (failPrevent) throw StateError('prevent failed');
    return true;
  }

  @override
  Future<bool> hideAsync() async {
    hideCalls++;
    if (hideGate != null) return hideGate!.future;
    if (failHide) throw StateError('hide failed');
    return true;
  }
}

void main() {
  tearDown(reset);

  test('ReactNativeSplash prevents auto-hide on init, tracks animating/visible through hide/show, and recovers from errors', () async {
    final bridge = _FakeRnSplash();
    final splash = ReactNativeSplash(bridge);
    bond(splashScreenBond, splash);

    expect(bridge.preventCalls, 1);
    expect(splash.visible, isTrue);
    expect(splash.showing, isTrue);
    expect(splash.animating, isFalse);
    expect(splash.capabilities, (
      supported: true,
      spinnerSupported: false,
      configurable: false,
      dynamicBackground: false,
    ));

    // While hideAsync is pending, animating is true; afterwards visible is false
    final gate = Completer<bool>();
    bridge.hideGate = gate;
    final hideFuture = splash.hide();
    expect(splash.animating, isTrue);
    expect(splash.visible, isTrue);
    gate.complete(true);
    await hideFuture;
    expect(splash.animating, isFalse);
    expect(splash.visible, isFalse);
    expect(bridge.hideCalls, 1);

    // show calls preventAutoHideAsync and marks visible
    await splash.show();
    expect(bridge.preventCalls, 2);
    expect(splash.visible, isTrue);

    // hideAsync failure still clears animating flag
    bridge.hideGate = null;
    bridge.failHide = true;
    await expectLater(splash.hide(), throwsStateError);
    expect(splash.animating, isFalse);
    expect(splash.visible, isTrue);
    bridge.failHide = false;

    // Works with SplashController
    final controller = SplashController(splash);
    controller.startTask('boot');
    await controller.completeTask('boot');
    expect(splash.visible, isFalse);

    // preventAutoHide: false skips init call; init errors are swallowed
    final manualBridge = _FakeRnSplash();
    final manual = ReactNativeSplash(
      manualBridge,
      rnConfig: const ReactNativeSplashConfig(preventAutoHide: false),
    );
    expect(manualBridge.preventCalls, 0);
    manual.configure(const SplashConfig(showSpinner: true));
    expect(manual.config.showSpinner, isTrue);

    final failInitBridge = _FakeRnSplash()..failPrevent = true;
    final resilient = ReactNativeSplash(failInitBridge);
    await Future<void>.delayed(Duration.zero);
    expect(resilient.visible, isTrue);
  });
}
