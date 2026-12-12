import 'package:flutter/foundation.dart' show defaultTargetPlatform;
import 'package:molecule_core/molecule_core.dart' show Bond;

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

typedef BrowserInfo = ({
  String name,
  String version,
  int majorVersion,
  String? engine,
  String? engineVersion,
});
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
    this.vendor,
    this.model,
  });
  final String userAgent;
  final BrowserInfo browser;
  final OperatingSystem os;
  final bool hasTouch, isMobile, isTablet;
  final String? vendor;
  final String? model;
  bool get isDesktop => !isMobile && !isTablet;
  String get name => '${os.name} ${browser.name}';
  String get type => isTablet
      ? 'tablet'
      : isMobile
      ? 'mobile'
      : 'desktop';
}

/// Provider interface for parsed device, screen, hardware, and feature info.
abstract interface class DeviceInfoProvider {
  DeviceProfile getDeviceInfo();
  ScreenInfo getScreenInfo();
  HardwareInfo getHardwareInfo();
  Set<DeviceFeature> getFeatureSupport();
  bool supports(DeviceFeature feature);
  String getUserAgent();
  String getPlatform();
  String getLanguage();
  List<String> getLanguages();
  bool isOnline();
  bool isStandalone();
  void refresh();
}

const deviceInfoBond = Bond<DeviceInfoProvider>('device-info');

/// Platform-agnostic [DeviceInfoProvider] with caching and injectable probes.
class NativeDeviceInfo implements DeviceInfoProvider {
  NativeDeviceInfo({
    String Function()? userAgent,
    String Function()? platform,
    String Function()? language,
    List<String> Function()? languages,
    bool Function()? online,
    bool Function()? standalone,
    bool Function()? hasTouch,
    ScreenInfo Function()? screenInfo,
    HardwareInfo Function()? hardwareInfo,
    Set<DeviceFeature> Function()? featureSupport,
  }) : _userAgent = userAgent ?? _defaultUserAgent,
       _platform = platform ?? _defaultPlatform,
       _language = language ?? _defaultLanguage,
       _languages = languages,
       _online = online ?? _defaultOnline,
       _standalone = standalone ?? _defaultStandalone,
       _hasTouch = hasTouch ?? _defaultHasTouch,
       _screenInfo = screenInfo ?? _defaultScreenInfo,
       _hardwareInfo = hardwareInfo ?? _defaultHardwareInfo,
       _featureSupport = featureSupport ?? _defaultFeatureSupport;

  final String Function() _userAgent;
  final String Function() _platform;
  final String Function() _language;
  final List<String> Function()? _languages;
  final bool Function() _online;
  final bool Function() _standalone;
  final bool Function() _hasTouch;
  final ScreenInfo Function() _screenInfo;
  final HardwareInfo Function() _hardwareInfo;
  final Set<DeviceFeature> Function() _featureSupport;

  DeviceProfile? _profile;
  HardwareInfo? _hardware;
  Set<DeviceFeature>? _features;

  static String _defaultUserAgent() => '';
  static String _defaultPlatform() => defaultTargetPlatform.name;
  static String _defaultLanguage() => 'en';
  static bool _defaultOnline() => true;
  static bool _defaultStandalone() => true;
  static bool _defaultHasTouch() => false;
  static ScreenInfo _defaultScreenInfo() => (
    width: 0,
    height: 0,
    availableWidth: 0,
    availableHeight: 0,
    pixelRatio: 1,
    colorDepth: 24,
    portrait: true,
    darkMode: false,
  );
  static HardwareInfo _defaultHardwareInfo() => (
    cpuCores: 1,
    maxTouchPoints: 0,
    hasWebGL: false,
    memory: null,
    renderer: null,
  );
  static Set<DeviceFeature> _defaultFeatureSupport() => const <DeviceFeature>{};

  @override
  DeviceProfile getDeviceInfo() =>
      _profile ??= parseUserAgent(getUserAgent(), hasTouch: _hasTouch());

  @override
  ScreenInfo getScreenInfo() => _screenInfo();

  @override
  HardwareInfo getHardwareInfo() => _hardware ??= _hardwareInfo();

  @override
  Set<DeviceFeature> getFeatureSupport() =>
      _features ??= Set<DeviceFeature>.unmodifiable(_featureSupport());

  @override
  bool supports(DeviceFeature feature) => getFeatureSupport().contains(feature);

  @override
  String getUserAgent() => _userAgent();

  @override
  String getPlatform() {
    final value = _platform();
    return value.isEmpty ? 'unknown' : value;
  }

  @override
  String getLanguage() {
    final value = _language();
    return value.isEmpty ? 'en' : value;
  }

  @override
  List<String> getLanguages() {
    final values = _languages?.call().where((l) => l.isNotEmpty).toList();
    if (values != null && values.isNotEmpty) return List.unmodifiable(values);
    return [getLanguage()];
  }

  @override
  bool isOnline() => _online();

  @override
  bool isStandalone() => _standalone();

  @override
  void refresh() {
    _profile = null;
    _hardware = null;
    _features = null;
  }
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

  String? engine;
  String? engineVersion;
  final webkit = match(r'AppleWebKit/([\d.]+)');
  final gecko = match(r'Gecko/([\d.]+)');
  final trident = match(r'Trident/([\d.]+)');
  final presto = match(r'Presto/([\d.]+)');
  if (trident.isNotEmpty) {
    engine = 'Trident';
    engineVersion = trident;
  } else if (presto.isNotEmpty) {
    engine = 'Presto';
    engineVersion = presto;
  } else if (gecko.isNotEmpty && !has('like Gecko')) {
    engine = 'Gecko';
    engineVersion = match(r'rv:([\d.]+)');
    if (engineVersion.isEmpty) engineVersion = gecko;
  } else if (webkit.isNotEmpty) {
    final isChromiumEngine =
        family != 'iOS' &&
        (name == 'Chrome' || name == 'Microsoft Edge' || name == 'Opera');
    engine = isChromiumEngine ? 'Blink' : 'WebKit';
    engineVersion = webkit;
  }

  String? vendor;
  String? model;
  if (has('iPhone')) {
    vendor = 'Apple';
    model = 'iPhone';
  } else if (has('iPad')) {
    vendor = 'Apple';
    model = 'iPad';
  } else if (has('iPod')) {
    vendor = 'Apple';
    model = 'iPod';
  } else if (has('Macintosh')) {
    vendor = 'Apple';
    model = 'Macintosh';
  } else {
    final samsung = RegExp(
      r'(SM-[A-Z0-9]+)',
      caseSensitive: false,
    ).firstMatch(ua);
    final pixel = RegExp(r'(Pixel[^;)]*)', caseSensitive: false).firstMatch(ua);
    if (samsung != null) {
      vendor = 'Samsung';
      model = samsung.group(1);
    } else if (pixel != null) {
      vendor = 'Google';
      model = pixel.group(1)?.trim();
    }
  }

  return DeviceProfile(
    ua,
    (
      name: name,
      version: version,
      majorVersion: major,
      engine: engine,
      engineVersion: engineVersion,
    ),
    (name: osName, version: osVersion, family: family),
    hasTouch: hasTouch,
    isMobile: has('Mobile|Android|iPhone|iPod|BlackBerry|IEMobile|Opera Mini'),
    isTablet: has('iPad|Android(?!.*Mobile)|Tablet'),
    vendor: vendor,
    model: model,
  );
}
