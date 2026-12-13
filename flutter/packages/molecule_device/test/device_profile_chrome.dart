import 'package:flutter_test/flutter_test.dart';
import 'package:molecule_core/molecule_core.dart';
import 'package:molecule_device/src/device_profile.dart';
import 'package:molecule_device/web_device.dart';
import 'package:web/web.dart' as web;

void main() {
  test(
    'Browser device reads screen and hardware and exposes browser capabilities',
    () async {
      final device = WebDevice();
      final profile = device.profile;
      final capabilities = device.features;
      expect(device.features, same(capabilities));
      device.refresh();
      expect(device.features, isNot(same(capabilities)));
      expect(device.profile, isNot(same(profile)));
      final info = await device.info();
      expect(info['browser'], 'Chrome');
      expect(device.userAgent, web.window.navigator.userAgent);
      expect(device.languages, contains(device.language));
      expect(device.screen.width, web.window.screen.width);
      expect(device.screen.pixelRatio, greaterThan(0));
      expect(device.hardware.cpuCores, greaterThan(0));
      expect(device.supports(DeviceFeature.webSocket), isTrue);
      expect(device.supports(DeviceFeature.localStorage), isTrue);
      expect(device.supports(DeviceFeature.indexedDB), isTrue);
    },
  );

  test('Browser WebDevice implements DeviceInfoProvider across all 18 DeviceFeature flags, screen, hardware, platform, languages, online, standalone, refresh, and deviceInfoBond', () {
    addTearDown(reset);
    final device = WebDevice();
    bond(deviceInfoBond, device);
    final bonded = getProvider(deviceInfoBond);

    expect(DeviceFeature.values, hasLength(18));
    final featureMap = <DeviceFeature, bool>{
      for (final f in DeviceFeature.values) f: bonded.supports(f),
    };
    expect(featureMap.keys, containsAll(DeviceFeature.values));
    expect(featureMap[DeviceFeature.webSocket], isTrue);
    expect(featureMap[DeviceFeature.localStorage], isTrue);
    expect(featureMap[DeviceFeature.indexedDB], isTrue);
    expect(featureMap[DeviceFeature.clipboard], isTrue);
    expect(featureMap[DeviceFeature.crypto], isTrue);

    final screen = bonded.getScreenInfo();
    expect(screen.width, greaterThanOrEqualTo(0));
    expect(screen.height, greaterThanOrEqualTo(0));
    expect(screen.pixelRatio, greaterThan(0));
    expect(screen.colorDepth, greaterThan(0));
    expect(screen.portrait, isA<bool>());
    expect(screen.darkMode, isA<bool>());

    final hw = bonded.getHardwareInfo();
    expect(hw.cpuCores, greaterThanOrEqualTo(1));
    expect(hw.maxTouchPoints, greaterThanOrEqualTo(0));
    expect(hw.hasWebGL, isA<bool>());

    expect(bonded.getPlatform(), isNotEmpty);
    expect(bonded.getLanguage(), isNotEmpty);
    expect(bonded.getLanguages(), isNotEmpty);
    expect(bonded.isOnline(), isA<bool>());
    expect(bonded.isStandalone(), isA<bool>());

    final beforeFeatures = bonded.getFeatureSupport();
    bonded.refresh();
    expect(bonded.getFeatureSupport(), isNot(same(beforeFeatures)));
  });
}
