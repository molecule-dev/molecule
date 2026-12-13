import 'package:flutter_test/flutter_test.dart';
import 'package:molecule_device/molecule_device.dart';
import 'package:screen_brightness/screen_brightness.dart';

class _FakeScreen implements ScreenBrightness {
  double level = 0.5;
  double systemLevel = 0.6;
  bool throwOnApp = false;
  bool throwOnSystem = false;
  bool automatic = false;
  final appWrites = <double>[];
  final systemWrites = <double>[];

  @override
  Future<double> get application async {
    if (throwOnApp) throw StateError('no app brightness');
    return level;
  }

  @override
  Future<double> get system async {
    if (throwOnSystem) throw StateError('no system brightness');
    return systemLevel;
  }

  @override
  Future<bool> get hasApplicationScreenBrightnessChanged async => !automatic;

  @override
  Future<void> setApplicationScreenBrightness(double value) async {
    automatic = false;
    appWrites.add(value);
    level = value;
  }

  @override
  Future<void> setSystemScreenBrightness(double value) async {
    systemWrites.add(value);
    systemLevel = value;
    level = value;
  }

  @override
  Future<void> resetApplicationScreenBrightness() async {
    automatic = true;
    level = systemLevel;
  }

  @override
  dynamic noSuchMethod(Invocation invocation) => super.noSuchMethod(invocation);
}

void main() {
  test('brightness supports persist, keepScreenOn hooks, setAutoBrightness(false), getState, getCapabilities, and sync withBrightness', () async {
    final screen = _FakeScreen();
    var keepOn = false;
    var throwOnKeep = false;
    final brightness = NativeBrightness(
      screen: screen,
      readKeepScreenOn: () async {
        if (throwOnKeep) throw StateError('wakelock unavailable');
        return keepOn;
      },
      writeKeepScreenOn: (value) async {
        keepOn = value;
      },
    );

    // persist: true writes to system brightness
    await brightness.setBrightness(0.85, persist: true);
    expect(screen.systemWrites, [0.85]);
    expect(screen.systemLevel, 0.85);

    // setAutoBrightness(false) locks current brightness into application level
    screen.automatic = true;
    await brightness.setAutoBrightness(false);
    expect(await brightness.isAutoBrightness(), isFalse);
    expect(screen.appWrites.last, closeTo(0.85, 1e-9));

    // setKeepScreenOn & isKeepScreenOn
    expect(await brightness.isKeepScreenOn(), isFalse);
    await brightness.setKeepScreenOn(true);
    expect(await brightness.isKeepScreenOn(), isTrue);

    // getState with system brightness present
    var state = await brightness.getState();
    expect(state.brightness, closeTo(0.85, 1e-9));
    expect(state.isAuto, isFalse);
    expect(state.systemBrightness, closeTo(0.85, 1e-9));
    expect(state.keepScreenOn, isTrue);

    // getState when system brightness throws
    screen.throwOnSystem = true;
    state = await brightness.getState();
    expect(state.systemBrightness, isNull);
    expect(state.keepScreenOn, isTrue);

    // getCapabilities partial and full
    var caps = await brightness.getCapabilities();
    expect(caps.supported, isTrue);
    expect(caps.canControlAuto, isFalse);
    expect(caps.canKeepScreenOn, isTrue);
    expect(caps.canReadSystemBrightness, isFalse);
    expect(caps.minBrightness, 0.0);
    expect(caps.maxBrightness, 1.0);

    screen.throwOnSystem = false;
    caps = await brightness.getCapabilities();
    expect(caps.canReadSystemBrightness, isTrue);

    screen.throwOnApp = true;
    throwOnKeep = true;
    caps = await brightness.getCapabilities();
    expect(caps.supported, isFalse);
    expect(caps.canKeepScreenOn, isFalse);
    screen.throwOnApp = false;
    throwOnKeep = false;

    // custom increase / decrease with clamping
    await brightness.setBrightness(0.4);
    await brightness.increase(0.25);
    expect(screen.level, closeTo(0.65, 1e-9));
    await brightness.decrease(0.3);
    expect(screen.level, closeTo(0.35, 1e-9));
    await brightness.increase(0.9);
    expect(screen.level, 1.0);
    await brightness.decrease(1.5);
    expect(screen.level, 0.0);

    // synchronous withBrightness callback restores previous value
    await brightness.setBrightness(0.3);
    final answer = await brightness.withBrightness(0.9, () {
      expect(screen.level, 0.9);
      return 42;
    });
    expect(answer, 42);
    expect(screen.level, closeTo(0.3, 1e-9));
  });

  testWidgets(
    'brightness animate: true cancels cleanly on external setBrightness, reset, and overlapping animations',
    (tester) async {
      final screen = _FakeScreen()..level = 0.0;
      final brightness = NativeBrightness(
        screen: screen,
        readKeepScreenOn: () async => false,
        writeKeepScreenOn: (_) async {},
      );

      // Animated brightness reaches target cleanly
      final completeTask = brightness.setBrightness(
        1.0,
        animate: true,
        duration: const Duration(milliseconds: 48),
      );
      await tester.pump();
      expect(brightness.animation.isAnimating, isTrue);
      await tester.pump(const Duration(milliseconds: 60));
      await completeTask;
      expect(brightness.animation.isAnimating, isFalse);
      expect(screen.level, 1.0);

      // Non-animated external setBrightness cancels an in-flight animation
      screen.appWrites.clear();
      final anim1 = brightness.setBrightness(
        0.0,
        animate: true,
        duration: const Duration(milliseconds: 64),
      );
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 16));
      expect(brightness.animation.isAnimating, isTrue);
      await brightness.setBrightness(0.8);
      expect(brightness.animation.isAnimating, isFalse);
      await tester.pump(const Duration(milliseconds: 100));
      await anim1;
      expect(screen.level, 0.8);

      // Reset during animation stops animation and restores auto
      final anim2 = brightness.setBrightness(
        0.1,
        animate: true,
        duration: const Duration(milliseconds: 64),
      );
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 16));
      await brightness.reset();
      expect(brightness.animation.isAnimating, isFalse);
      await tester.pump(const Duration(milliseconds: 100));
      await anim2;
      expect(screen.automatic, isTrue);

      // Overlapping animations: second supersedes first and ends at second target
      await brightness.setBrightness(0.2);
      final first = brightness.setBrightness(
        0.9,
        animate: true,
        duration: const Duration(milliseconds: 64),
      );
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 16));
      final second = brightness.setBrightness(
        0.35,
        animate: true,
        duration: const Duration(milliseconds: 48),
      );
      await tester.pump(const Duration(milliseconds: 100));
      await Future.wait([first, second]);
      expect(brightness.animation.isAnimating, isFalse);
      expect(screen.level, closeTo(0.35, 1e-9));
    },
  );
}
