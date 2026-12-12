import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:molecule_core/molecule_core.dart';
import 'package:molecule_device/molecule_device.dart';

class Supply implements PowerProvider {
  PowerStatus value = const PowerStatus(.04, 'discharging');
  @override
  Future<PowerStatus> status() async => value;
  @override
  Stream<PowerStatus> get changes =>
      Stream.fromIterable([value, const PowerStatus(.3, 'charging')]);
}

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();
  tearDown(reset);
  test(
    'power policy honors levels, threshold events, timeout and fallback',
    () async {
      final supply = Supply();
      bond(batteryBond, supply);
      final power = getProvider(batteryBond);
      expect((await power.status()).isCritical, isTrue);
      expect((await power.status()).levelText, '4%');
      expect(await power.below(.2).toList(), [.04]);
      expect(await power.waitForLevel(.8, timeout: Duration.zero), isFalse);
      expect(await power.execute(() => 1, fallback: () => 2), 2);
      supply.value = const PowerStatus(.8, 'charging');
      expect(await power.execute(() => 1), 1);
      expect((await power.status()).icon, 'battery-charging');
      expect(await power.waitForLevel(.8), isTrue);
    },
  );
  test('platform clipboard and haptic messages', () async {
    final calls = <MethodCall>[];
    final messenger =
        TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger;
    messenger.setMockMethodCallHandler(SystemChannels.platform, (call) async {
      calls.add(call);
      return call.method == 'Clipboard.getData' ? {'text': 'example'} : null;
    });
    addTearDown(
      () => messenger.setMockMethodCallHandler(SystemChannels.platform, null),
    );
    bond(device, PlatformDevice());
    final platform = getProvider(device);
    await platform.copy('example');
    expect(await platform.paste(), 'example');
    await platform.impact(Impact.heavy);
    expect(calls.first.arguments, {'text': 'example'});
    expect(calls.last.method, 'HapticFeedback.vibrate');
    expect(calls.last.arguments, 'HapticFeedbackType.heavyImpact');
  });
}
