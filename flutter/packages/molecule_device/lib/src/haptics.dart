import 'package:flutter/foundation.dart';
import 'package:flutter/services.dart';
import 'package:molecule_core/molecule_core.dart';
import 'package:vibration/vibration.dart';

enum ImpactStyle { light, medium, heavy, rigid, soft }

enum HapticNotification { success, warning, error }

class HapticStep {
  const HapticStep.impact([this.style = ImpactStyle.medium]) : _ms = 0;
  const HapticStep.pause(int milliseconds)
    : assert(milliseconds >= 0),
      style = null,
      _ms = milliseconds;
  final ImpactStyle? style;
  final int _ms;
  Duration get delay => Duration(milliseconds: _ms);
}

abstract final class HapticPatterns {
  static const _light = HapticStep.impact(ImpactStyle.light),
      _medium = HapticStep.impact(),
      _heavy = HapticStep.impact(ImpactStyle.heavy),
      _gap = HapticStep.pause(100);
  static const doubleTap = [_light, _gap, _light];
  static const tripleTap = [...doubleTap, _gap, _light];
  static const success = [_light, _gap, _medium];
  static const error = [_heavy, _gap, _heavy, _gap, _heavy];
  static const warning = [_medium, HapticStep.pause(200), _medium];
  static const heartbeat = [_heavy, _gap, _light, HapticStep.pause(400)];
}

typedef HapticCapabilities = ({
  bool supported,
  bool impactFeedback,
  bool notificationFeedback,
  bool selectionFeedback,
  bool customPatterns,
});

abstract interface class HapticsProvider {
  Future<void> impact([ImpactStyle style]);
  Future<void> notification([HapticNotification type]);
  Future<void> selection();
  Future<void> vibrate([Duration duration]);
  Future<void> playPattern(Iterable<HapticStep> pattern);
  Future<bool> isSupported();
  Future<HapticCapabilities> getCapabilities();
}

const hapticsBond = Bond<HapticsProvider>('haptics');

class NativeHaptics implements HapticsProvider {
  NativeHaptics({Future<void> Function(Duration)? pause})
    : _pause = pause ?? Future<void>.delayed;
  final Future<void> Function(Duration) _pause;
  bool get _native =>
      !kIsWeb &&
      (defaultTargetPlatform == TargetPlatform.android ||
          defaultTargetPlatform == TargetPlatform.iOS);
  @override
  Future<bool> isSupported() => Vibration.hasVibrator();
  @override
  Future<HapticCapabilities> getCapabilities() async {
    final supported = await isSupported();
    return (
      supported: supported,
      impactFeedback: supported,
      notificationFeedback: supported,
      selectionFeedback: supported,
      customPatterns: supported,
    );
  }

  @override
  Future<void> impact([ImpactStyle style = ImpactStyle.medium]) async {
    if (!_native) {
      await vibrate(
        Duration(
          milliseconds: switch (style) {
            ImpactStyle.soft => 10,
            ImpactStyle.light => 15,
            ImpactStyle.medium => 25,
            ImpactStyle.rigid => 30,
            ImpactStyle.heavy => 40,
          },
        ),
      );
      return;
    }
    switch (style) {
      case ImpactStyle.light:
        await HapticFeedback.lightImpact();
      case ImpactStyle.medium:
        await HapticFeedback.mediumImpact();
      case ImpactStyle.heavy:
        await HapticFeedback.heavyImpact();
      case ImpactStyle.rigid:
      case ImpactStyle.soft:
        final rigid = style == ImpactStyle.rigid;
        if (await Vibration.hasAmplitudeControl() ||
            defaultTargetPlatform == TargetPlatform.iOS) {
          await Vibration.vibrate(
            duration: rigid ? 15 : 30,
            amplitude: rigid ? 255 : 60,
            sharpness: rigid ? 1 : 0,
          );
        } else if (rigid) {
          await HapticFeedback.heavyImpact();
        } else {
          await HapticFeedback.lightImpact();
        }
    }
  }

  @override
  Future<void> notification([
    HapticNotification type = HapticNotification.success,
  ]) async {
    if (!_native) {
      await playPattern(switch (type) {
        HapticNotification.success => HapticPatterns.success,
        HapticNotification.warning => HapticPatterns.warning,
        HapticNotification.error => HapticPatterns.error,
      });
      return;
    }
    await switch (type) {
      HapticNotification.success => HapticFeedback.successNotification(),
      HapticNotification.warning => HapticFeedback.warningNotification(),
      HapticNotification.error => HapticFeedback.errorNotification(),
    };
  }

  @override
  Future<void> selection() =>
      _native ? HapticFeedback.selectionClick() : impact(ImpactStyle.light);
  @override
  Future<void> vibrate([
    Duration duration = const Duration(milliseconds: 100),
  ]) async {
    if (duration.isNegative) throw ArgumentError.value(duration);
    if (duration.inMilliseconds > 0 && await isSupported())
      await Vibration.vibrate(duration: duration.inMilliseconds);
  }

  @override
  Future<void> playPattern(Iterable<HapticStep> pattern) async {
    for (final step in pattern) {
      final style = step.style;
      if (style == null) {
        await _pause(step.delay);
      } else {
        await impact(style);
      }
    }
  }
}
