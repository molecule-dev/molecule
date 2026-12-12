import 'package:flutter_test/flutter_test.dart';
import 'package:molecule_core/molecule_core.dart';
import 'package:molecule_device/src/device_profile.dart';

void main() {
  test('Device info recognizes iOS browsers despite Safari and Mac compatibility tokens', () {
    for (final entry in {
      'CriOS/125.0.6422.80': ('Chrome', 125),
      'FxiOS/126.0': ('Firefox', 126),
      'EdgiOS/125.0': ('Microsoft Edge', 125),
      'Version/17.5': ('Safari', 17),
    }.entries) {
      final profile = parseUserAgent(
        'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 ${entry.key} Mobile/15E148 Safari/605.1.15',
      );
      expect(profile.os.family, 'iOS');
      expect(profile.os.version, '17.5');
      expect(profile.name, 'iOS ${entry.value.$1}');
      expect(profile.browser.majorVersion, entry.value.$2);
    }
  });
  test('Device info distinguishes browser families when user agents contain multiple engines', () {
    final edge = parseUserAgent(
      'Windows NT 10.0 Chrome/133.1 Safari/537.36 Edg/134.5',
    );
    expect(edge.name, 'Windows 10/11 Microsoft Edge');
    expect(edge.browser.majorVersion, 134);
    expect(edge.isDesktop, isTrue);
    final tablet = parseUserAgent(
      'iPad; CPU OS 17_2 like Mac OS X Version/17.2 Mobile Safari/604.1',
      hasTouch: true,
    );
    expect(tablet.os.family, 'iOS');
    expect(tablet.os.version, '17.2');
    expect(tablet.browser.name, 'Safari');
    expect(tablet.hasTouch, isTrue);
    expect(tablet.type, 'tablet');
  });
  test('Device info separates Android tablets, phones and unknown agents', () {
    expect(parseUserAgent('Linux Android 13 Chrome/122.1').type, 'tablet');
    expect(parseUserAgent('Android 13 Mobile Firefox/130.0').type, 'mobile');
    expect(
      parseUserAgent('Android 13 Mobile Chrome/120 OPR/88.0').browser.name,
      'Opera',
    );
    expect(parseUserAgent('').browser.majorVersion, 0);
    expect(parseUserAgent('').os.family, 'Unknown');
  });

  test('Device info exposes browser engine, vendor/model, NativeDeviceInfo caching/refresh, and deviceInfoBond', () {
    addTearDown(reset);

    final chromeDesktop = parseUserAgent(
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_5) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
    );
    expect(chromeDesktop.browser.engine, 'Blink');
    expect(chromeDesktop.browser.engineVersion, '537.36');
    expect(chromeDesktop.vendor, 'Apple');
    expect(chromeDesktop.model, 'Macintosh');

    final firefox = parseUserAgent(
      'Mozilla/5.0 (X11; Linux x86_64; rv:128.0) Gecko/20100101 Firefox/128.0',
    );
    expect(firefox.browser.engine, 'Gecko');
    expect(firefox.browser.engineVersion, '128.0');

    final iphone = parseUserAgent(
      'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 Version/17.5 Mobile Safari/605.1.15',
    );
    expect(iphone.browser.engine, 'WebKit');
    expect(iphone.vendor, 'Apple');
    expect(iphone.model, 'iPhone');

    final samsung = parseUserAgent(
      'Mozilla/5.0 (Linux; Android 14; SM-S928B) AppleWebKit/537.36 Chrome/124.0 Mobile Safari/537.36',
    );
    expect(samsung.vendor, 'Samsung');
    expect(samsung.model, 'SM-S928B');

    final pixel = parseUserAgent(
      'Mozilla/5.0 (Linux; Android 14; Pixel 8 Pro) AppleWebKit/537.36 Chrome/124.0 Mobile Safari/537.36',
    );
    expect(pixel.vendor, 'Google');
    expect(pixel.model, 'Pixel 8 Pro');

    var ua = chromeDesktop.userAgent;
    var screenWidth = 1440;
    var cores = 8;
    var feats = <DeviceFeature>{DeviceFeature.webSocket, DeviceFeature.crypto};
    var langs = <String>[];

    final native = NativeDeviceInfo(
      userAgent: () => ua,
      platform: () => '',
      language: () => 'fr-FR',
      languages: () => langs,
      online: () => true,
      standalone: () => false,
      hasTouch: () => false,
      screenInfo: () => (
        width: screenWidth,
        height: 900,
        availableWidth: screenWidth,
        availableHeight: 860,
        pixelRatio: 2.0,
        colorDepth: 24,
        portrait: false,
        darkMode: true,
      ),
      hardwareInfo: () => (
        cpuCores: cores,
        maxTouchPoints: 0,
        hasWebGL: true,
        memory: 16,
        renderer: 'Metal',
      ),
      featureSupport: () => feats,
    );

    bond(deviceInfoBond, native);
    final bonded = getProvider(deviceInfoBond);
    expect(bonded.getPlatform(), 'unknown');
    expect(bonded.getLanguage(), 'fr-FR');
    expect(bonded.getLanguages(), ['fr-FR']);
    langs = ['fr-FR', 'en-US'];
    expect(bonded.getLanguages(), ['fr-FR', 'en-US']);
    expect(bonded.isOnline(), isTrue);
    expect(bonded.isStandalone(), isFalse);
    expect(bonded.supports(DeviceFeature.crypto), isTrue);
    expect(bonded.supports(DeviceFeature.nfc), isFalse);

    // Screen info always refreshes, while profile/hardware/features are cached until refresh()
    final cachedProfile = bonded.getDeviceInfo();
    final cachedHardware = bonded.getHardwareInfo();
    final cachedFeatures = bonded.getFeatureSupport();
    screenWidth = 1920;
    expect(bonded.getScreenInfo().width, 1920);
    ua = firefox.userAgent;
    cores = 16;
    feats = {DeviceFeature.localStorage};
    expect(bonded.getDeviceInfo(), same(cachedProfile));
    expect(bonded.getHardwareInfo(), equals(cachedHardware));
    expect(bonded.getFeatureSupport(), same(cachedFeatures));

    bonded.refresh();
    expect(bonded.getDeviceInfo().browser.name, 'Firefox');
    expect(bonded.getHardwareInfo().cpuCores, 16);
    expect(bonded.supports(DeviceFeature.localStorage), isTrue);
    expect(bonded.supports(DeviceFeature.crypto), isFalse);
  });
}
