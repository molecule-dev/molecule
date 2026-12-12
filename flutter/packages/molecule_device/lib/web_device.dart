import 'dart:js_interop';
import 'dart:js_interop_unsafe';

import 'package:web/web.dart' as web;

import 'src/device_profile.dart';
import 'src/device.dart';

class WebDevice extends PlatformDevice {
  final _nav = web.window.navigator;
  String get userAgent => _nav.userAgent;
  String get platform => _nav.platform.isEmpty ? 'unknown' : _nav.platform;
  String get language => _nav.language.isEmpty ? 'en' : _nav.language;
  List<String> get languages =>
      _nav.languages.toDart.map((v) => v.toDart).toList();
  bool get online => _nav.onLine;
  bool get standalone =>
      web.window.matchMedia('(display-mode: standalone)').matches ||
      (_nav['standalone'] as JSBoolean?)?.toDart == true ||
      web.document.referrer.startsWith('android-app://');
  DeviceProfile? _profile;
  HardwareInfo? _snapshot;
  Set<DeviceFeature>? _features;
  void refresh() {
    _profile = null;
    _snapshot = null;
    _features = null;
  }

  DeviceProfile get profile => _profile ??= parseUserAgent(
    userAgent,
    hasTouch: _nav.maxTouchPoints > 0 || web.window.has('ontouchstart'),
  );
  ScreenInfo get screen {
    final w = web.window, s = w.screen;
    return (
      width: s.width,
      height: s.height,
      availableWidth: s.availWidth,
      availableHeight: s.availHeight,
      pixelRatio: w.devicePixelRatio,
      colorDepth: s.colorDepth,
      portrait:
          w.innerHeight > w.innerWidth ||
          s.orientation.type.contains('portrait'),
      darkMode: w.matchMedia('(prefers-color-scheme: dark)').matches,
    );
  }

  HardwareInfo get hardware => _snapshot ??= _hardware();
  HardwareInfo _hardware() {
    bool gpu = false;
    String? renderer;
    try {
      final canvas = web.HTMLCanvasElement();
      final context = canvas.getContext('webgl') as web.WebGLRenderingContext?;
      gpu = context != null;
      if (context?.getExtension('WEBGL_debug_renderer_info') != null) {
        renderer = (context!.getParameter(0x9246) as JSString?)?.toDart;
      }
    } catch (_) {}
    return (
      cpuCores: _nav.hardwareConcurrency,
      maxTouchPoints: _nav.maxTouchPoints,
      hasWebGL: gpu,
      memory: (_nav['deviceMemory'] as JSNumber?)?.toDartDouble,
      renderer: renderer,
    );
  }

  Set<DeviceFeature> get features =>
      _features ??= Set<DeviceFeature>.unmodifiable(
        DeviceFeature.values.where((feature) {
          final w = web.window, d = web.document;
          return switch (feature) {
            DeviceFeature.pushNotifications =>
              _nav.has('serviceWorker') && w.has('PushManager'),
            DeviceFeature.webShare => _nav.has('share'),
            DeviceFeature.nfc => w.has('NDEFReader'),
            DeviceFeature.vibration => _nav.has('vibrate'),
            DeviceFeature.webUSB => _nav.has('usb'),
            DeviceFeature.webSerial => _nav.has('serial'),
            DeviceFeature.webAuthn =>
              _nav.has('credentials') && w.has('PublicKeyCredential'),
            DeviceFeature.indexedDB ||
            DeviceFeature.localStorage => w.has(feature.name),
            DeviceFeature.webSocket => w.has('WebSocket'),
            DeviceFeature.fullscreen =>
              d.has('fullscreenEnabled') || d.has('webkitFullscreenEnabled'),
            DeviceFeature.pictureInPicture => d.has('pictureInPictureEnabled'),
            DeviceFeature.crypto => w.has('crypto') && w.crypto.has('subtle'),
            _ => _nav.has(feature.name),
          };
        }),
      );
  bool supports(DeviceFeature feature) => features.contains(feature);
  @override
  Future<Map<String, Object?>> info() async => {
    'name': profile.name,
    'browser': profile.browser.name,
    'version': profile.browser.version,
    'os': profile.os.name,
    'platform': platform,
    'type': profile.type,
    'language': language,
    'online': online,
    'standalone': standalone,
    'hasTouch': profile.hasTouch,
  };
}
