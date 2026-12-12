import 'package:flutter_test/flutter_test.dart';
import 'package:molecule_device/src/device_profile.dart';

void main() {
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
}
