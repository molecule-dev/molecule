enum DeviceFeature {
  serviceWorker,
  pushNotifications,
  webShare,
  geolocation,
  mediaDevices,
  bluetooth,
  nfc,
  vibration,
  webUSB,
  webSerial,
  webAuthn,
  indexedDB,
  localStorage,
  webSocket,
  fullscreen,
  pictureInPicture,
  crypto,
  clipboard,
}

typedef BrowserInfo = ({String name, String version, int majorVersion});
typedef OperatingSystem = ({String name, String version, String family});
typedef HardwareInfo = ({
  int cpuCores,
  int maxTouchPoints,
  bool hasWebGL,
  double? memory,
  String? renderer,
});
typedef ScreenInfo = ({
  int width,
  int height,
  int availableWidth,
  int availableHeight,
  double pixelRatio,
  int colorDepth,
  bool portrait,
  bool darkMode,
});

class DeviceProfile {
  const DeviceProfile(
    this.userAgent,
    this.browser,
    this.os, {
    required this.hasTouch,
    required this.isMobile,
    required this.isTablet,
  });
  final String userAgent;
  final BrowserInfo browser;
  final OperatingSystem os;
  final bool hasTouch, isMobile, isTablet;
  bool get isDesktop => !isMobile && !isTablet;
  String get name => '${os.name} ${browser.name}';
  String get type => isTablet
      ? 'tablet'
      : isMobile
      ? 'mobile'
      : 'desktop';
}

DeviceProfile parseUserAgent(String ua, {bool hasTouch = false}) {
  String match(String pattern) =>
      RegExp(pattern, caseSensitive: false).firstMatch(ua)?.group(1) ?? '';
  bool has(String pattern) =>
      RegExp(pattern, caseSensitive: false).hasMatch(ua);
  var name = 'Unknown', version = '';
  for (final entry in {
    'Opera': r'(?:Opera|OPR)[/ ]([\d.]+)',
    'Microsoft Edge': r'Edg(?:A|iOS)?/([\d.]+)',
    'Firefox': r'(?:Firefox|FxiOS)/([\d.]+)',
    'Chrome': r'(?:Chrome|CriOS)/([\d.]+)',
    'Safari': r'Version/([\d.]+).*Safari',
    'Internet Explorer': r'(?:MSIE |Trident.*rv:)([\d.]+)',
  }.entries) {
    version = match(entry.value);
    if (version.isNotEmpty) {
      name = entry.key;
      break;
    }
  }
  final major = int.tryParse(version.split('.').first) ?? 0;
  final windows = match(r'Windows NT ([\d.]+)');
  final family = windows.isNotEmpty
      ? 'Windows'
      : has('iPhone|iPad|iPod')
      ? 'iOS'
      : has('Android')
      ? 'Android'
      : has('Mac OS X')
      ? 'macOS'
      : has('CrOS')
      ? 'Chrome OS'
      : has('Linux')
      ? 'Linux'
      : 'Unknown';
  final osName = switch (windows) {
    '10.0' => 'Windows 10/11',
    '6.3' => 'Windows 8.1',
    '6.2' => 'Windows 8',
    '6.1' => 'Windows 7',
    _ => family,
  };
  final osVersion = switch (family) {
    'Windows' => windows,
    'Android' => match(r'Android ([\d.]+)'),
    'iOS' => match(r'OS ([\d_]+)').replaceAll('_', '.'),
    'macOS' => match(r'Mac OS X ([\d_.]+)').replaceAll('_', '.'),
    _ => '',
  };
  return DeviceProfile(
    ua,
    (name: name, version: version, majorVersion: major),
    (name: osName, version: osVersion, family: family),
    hasTouch: hasTouch,
    isMobile: has('Mobile|Android|iPhone|iPod|BlackBerry|IEMobile|Opera Mini'),
    isTablet: has('iPad|Android(?!.*Mobile)|Tablet'),
  );
}
