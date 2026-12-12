import 'package:flutter_test/flutter_test.dart';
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
}
