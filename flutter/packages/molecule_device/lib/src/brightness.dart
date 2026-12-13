import 'dart:async';

import 'package:molecule_core/molecule_core.dart';
import 'package:screen_brightness/screen_brightness.dart';
import 'package:wakelock_plus/wakelock_plus.dart';

const brightnessBond = Bond<BrightnessProvider>('brightness');
typedef BrightnessState = ({
  double brightness,
  bool isAuto,
  double? systemBrightness,
  bool keepScreenOn,
});
typedef BrightnessCapabilities = ({
  bool supported,
  bool canControlAuto,
  bool canKeepScreenOn,
  bool canReadSystemBrightness,
  double minBrightness,
  double maxBrightness,
});

abstract interface class BrightnessProvider {
  Future<double> getBrightness();
  Future<void> setBrightness(
    double value, {
    bool persist = false,
    bool animate = false,
    Duration duration = const Duration(milliseconds: 300),
  });
  Future<BrightnessState> getState();
  Future<bool> isAutoBrightness();
  Future<void> setAutoBrightness(bool enabled);
  Future<void> setKeepScreenOn(bool keepOn);
  Future<bool> isKeepScreenOn();
  Future<void> reset();
  Future<BrightnessCapabilities> getCapabilities();
}

int brightnessPercentage(double value) => (value * 100).round();
double brightnessFromPercentage(num percentage) => percentage / 100;
double clampBrightness(double value) {
  if (!value.isFinite) throw ArgumentError.value(value);
  return value.clamp(0, 1);
}

class NativeBrightness implements BrightnessProvider {
  NativeBrightness({
    ScreenBrightness? screen,
    Future<bool> Function()? readKeepScreenOn,
    Future<void> Function(bool keepOn)? writeKeepScreenOn,
  }) : _screen = screen ?? ScreenBrightness(),
       _readKeepScreenOn = readKeepScreenOn ?? _defaultReadKeepScreenOn,
       _writeKeepScreenOn = writeKeepScreenOn ?? _defaultWriteKeepScreenOn;
  final ScreenBrightness _screen;
  final Future<bool> Function() _readKeepScreenOn;
  final Future<void> Function(bool keepOn) _writeKeepScreenOn;

  static Future<bool> _defaultReadKeepScreenOn() => WakelockPlus.enabled;
  static Future<void> _defaultWriteKeepScreenOn(bool keepOn) =>
      WakelockPlus.toggle(enable: keepOn);

  late final animation = BrightnessController(_AnimationTarget(this));

  Future<void> _writeBrightness(double target, {required bool persist}) =>
      persist
      ? _screen.setSystemScreenBrightness(target)
      : _screen.setApplicationScreenBrightness(target);

  @override
  Future<double> getBrightness() => _screen.application;
  @override
  Future<void> setBrightness(
    double value, {
    bool persist = false,
    bool animate = false,
    Duration duration = const Duration(milliseconds: 300),
  }) async {
    final target = clampBrightness(value);
    if (animate) {
      await animation.animateTo(target, duration: duration, persist: persist);
      return;
    }
    animation.stop();
    await _writeBrightness(target, persist: persist);
  }

  @override
  Future<bool> isAutoBrightness() async =>
      !await _screen.hasApplicationScreenBrightnessChanged;
  @override
  Future<void> setAutoBrightness(bool enabled) async {
    if (enabled) {
      await reset();
    } else {
      await setBrightness(await getBrightness());
    }
  }

  @override
  Future<bool> isKeepScreenOn() => _readKeepScreenOn();
  @override
  Future<void> setKeepScreenOn(bool keepOn) => _writeKeepScreenOn(keepOn);
  @override
  Future<void> reset() {
    animation.stop();
    return _screen.resetApplicationScreenBrightness();
  }

  @override
  Future<BrightnessState> getState() async {
    double? system;
    try {
      system = await _screen.system;
    } catch (_) {
      /* The system level is optional. */
    }
    return (
      brightness: await getBrightness(),
      isAuto: await isAutoBrightness(),
      systemBrightness: system,
      keepScreenOn: await isKeepScreenOn(),
    );
  }

  @override
  Future<BrightnessCapabilities> getCapabilities() async {
    bool supported = false, system = false, keep = false;
    try {
      await getBrightness();
      supported = true;
    } catch (_) {}
    try {
      await _screen.system;
      system = true;
    } catch (_) {}
    try {
      await isKeepScreenOn();
      keep = true;
    } catch (_) {}
    return (
      supported: supported,
      canControlAuto: false,
      canKeepScreenOn: keep,
      canReadSystemBrightness: system,
      minBrightness: 0.0,
      maxBrightness: 1.0,
    );
  }
}

extension BrightnessOperations on BrightnessProvider {
  Future<void> setMax() => setBrightness(1);
  Future<void> setMin() => setBrightness(0);
  Future<void> setHalf() => setBrightness(.5);
  Future<void> increase([double amount = .1]) async =>
      setBrightness(clampBrightness(await getBrightness() + amount));
  Future<void> decrease([double amount = .1]) => increase(-amount);
  Future<T> withBrightness<T>(double value, FutureOr<T> Function() run) async {
    final previous = await getBrightness();
    try {
      await setBrightness(value);
      return await run();
    } finally {
      await setBrightness(previous);
    }
  }
}

class BrightnessController {
  BrightnessController(this.provider);
  final BrightnessProvider provider;
  int _generation = 0;
  bool _running = false;
  bool get isAnimating => _running;
  void stop() {
    _generation++;
    _running = false;
  }

  Future<void> animateTo(
    double value, {
    Duration duration = const Duration(milliseconds: 300),
    bool persist = false,
  }) async {
    final target = clampBrightness(value);
    final ticket = ++_generation;
    _running = true;
    try {
      final start = await provider.getBrightness();
      final frames = (duration.inMicroseconds / 16667).ceil().clamp(1, 3600);
      for (int i = 1; i <= frames; i++) {
        if (duration > Duration.zero)
          await Future<void>.delayed(duration ~/ frames);
        if (ticket != _generation) return;
        final remaining = 1 - i / frames;
        await provider.setBrightness(
          i == frames
              ? target
              : target + (start - target) * remaining * remaining * remaining,
          persist: persist,
        );
      }
    } finally {
      if (ticket == _generation) _running = false;
    }
  }
}

class _AnimationTarget implements BrightnessProvider {
  _AnimationTarget(this._owner);
  final NativeBrightness _owner;

  @override
  Future<double> getBrightness() => _owner.getBrightness();

  @override
  Future<void> setBrightness(
    double value, {
    bool persist = false,
    bool animate = false,
    Duration duration = const Duration(milliseconds: 300),
  }) => _owner._writeBrightness(clampBrightness(value), persist: persist);

  @override
  Future<BrightnessState> getState() => _owner.getState();

  @override
  Future<bool> isAutoBrightness() => _owner.isAutoBrightness();

  @override
  Future<void> setAutoBrightness(bool enabled) =>
      _owner.setAutoBrightness(enabled);

  @override
  Future<void> setKeepScreenOn(bool keepOn) => _owner.setKeepScreenOn(keepOn);

  @override
  Future<bool> isKeepScreenOn() => _owner.isKeepScreenOn();

  @override
  Future<void> reset() => _owner.reset();

  @override
  Future<BrightnessCapabilities> getCapabilities() => _owner.getCapabilities();
}
