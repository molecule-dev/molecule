import 'package:flutter/foundation.dart';
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:molecule_core/molecule_core.dart';
import 'package:molecule_device/molecule_device.dart';

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();
  test('haptics map intensities, notification types, durations and pauses to Flutter channels', () async {
    final messenger =
        TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger;
    const channel = MethodChannel('vibration');
    debugDefaultTargetPlatformOverride = TargetPlatform.android;
    final log = <Object?>[];
    var available = true;
    messenger.setMockMethodCallHandler(channel, (call) async {
      if (call.method.startsWith('has')) return available;
      log.add(call.arguments);
      return null;
    });
    messenger.setMockMethodCallHandler(SystemChannels.platform, (call) async {
      log.add(call.arguments);
      return null;
    });
    addTearDown(() {
      messenger.setMockMethodCallHandler(channel, null);
      messenger.setMockMethodCallHandler(SystemChannels.platform, null);
      debugDefaultTargetPlatformOverride = null;
      reset();
    });
    bond(
      hapticsBond,
      NativeHaptics(
        pause: (d) async {
          log.add(d.inMilliseconds);
        },
      ),
    );
    final h = getProvider(hapticsBond);
    expect((await h.getCapabilities()).customPatterns, isTrue);
    await h.playPattern(HapticPatterns.heartbeat);
    expect(log, [
      'HapticFeedbackType.heavyImpact',
      100,
      'HapticFeedbackType.lightImpact',
      400,
    ]);
    log.clear();
    await h.impact();
    await h.selection();
    for (final type in HapticNotification.values) {
      await h.notification(type);
    }
    expect(log, [
      'HapticFeedbackType.mediumImpact',
      'HapticFeedbackType.selectionClick',
      'HapticFeedbackType.successNotification',
      'HapticFeedbackType.warningNotification',
      'HapticFeedbackType.errorNotification',
    ]);
    log.clear();
    await h.impact(ImpactStyle.soft);
    await h.impact(ImpactStyle.rigid);
    await h.vibrate(const Duration(milliseconds: 234));
    expect(
      (log[0] as Map)['amplitude'],
      lessThan((log[1] as Map)['amplitude']),
    );
    expect((log.last as Map)['duration'], 234);
    available = false;
    expect(await h.isSupported(), isFalse);
    await h.vibrate();
    expect(log, hasLength(3));
    await expectLater(
      h.vibrate(const Duration(milliseconds: -1)),
      throwsArgumentError,
    );
  });
}
