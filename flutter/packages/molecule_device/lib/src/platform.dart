import 'dart:async';

import 'package:flutter/foundation.dart';
import 'package:flutter/widgets.dart';
import 'package:molecule_core/molecule_core.dart';

import 'lifecycle.dart';

enum AppPlatform { web, ios, android, electron, macos, windows, linux, fuchsia }

AppPlatform detectPlatform({bool web = kIsWeb, TargetPlatform? target}) => web
    ? AppPlatform.web
    : switch (target ?? defaultTargetPlatform) {
        TargetPlatform.iOS => AppPlatform.ios,
        TargetPlatform.android => AppPlatform.android,
        TargetPlatform.macOS => AppPlatform.macos,
        TargetPlatform.windows => AppPlatform.windows,
        TargetPlatform.linux => AppPlatform.linux,
        TargetPlatform.fuchsia => AppPlatform.fuchsia,
      };

class PlatformInfo {
  const PlatformInfo(
    this.platform, {
    this.isDevelopment = kDebugMode,
    this.isProduction = kReleaseMode,
    this.userAgent,
    this.appVersion = const String.fromEnvironment('APP_VERSION'),
  });
  final AppPlatform platform;
  final bool isDevelopment, isProduction;
  final String? userAgent, appVersion;
  bool get isWeb => platform == AppPlatform.web;
  bool get isNative => !isWeb;
  bool get isMobile =>
      platform == AppPlatform.android || platform == AppPlatform.ios;
  bool get isDesktop => const {
    AppPlatform.macos,
    AppPlatform.windows,
    AppPlatform.linux,
    AppPlatform.electron,
  }.contains(platform);
}

PlatformInfo? _cache;
PlatformInfo platform() => _cache ??= PlatformInfo(detectPlatform());
void resetPlatformCache() => _cache = null;
bool isPlatform(Iterable<AppPlatform> choices) =>
    choices.contains(detectPlatform());
T onPlatform<T>(
  Map<AppPlatform, T Function()> handlers, {
  required T Function() fallback,
}) => (handlers[detectPlatform()] ?? fallback)();

abstract interface class PushRegistration {
  Future<void> register();
}

const pushRegistrationBond = Bond<PushRegistration>('push');
typedef StartupState = ({
  bool ready,
  bool deviceReady,
  bool pushReady,
  Object? error,
});

/// Coordinates Flutter binding initialization, optional push registration and
/// initial and subsequent route delivery. Optional services can fail independently.
class PlatformApp {
  PlatformApp({
    this.onDeepLink,
    this.registerPush,
    this.enablePush = false,
    this.whenReady,
    this.waitForDevice,
    this.onWarning,
  }) : _pushReady = !enablePush && registerPush == null;
  final FutureOr<void> Function()? whenReady, waitForDevice, registerPush;
  final ValueChanged<Uri>? onDeepLink;
  final ValueChanged<Object>? onWarning;
  final bool enablePush;
  final _listeners = <ValueChanged<StartupState>>{};
  final _readyCallbacks = <VoidCallback>{};
  bool _ready = false, _deviceReady = false, _pushReady, _disposed = false;
  Object? _error;
  Future<void>? _pending;
  VoidCallback? _detach;
  bool get isReady => _ready;
  StartupState get state => (
    ready: _ready,
    deviceReady: _deviceReady,
    pushReady: _pushReady,
    error: _error,
  );
  VoidCallback subscribe(ValueChanged<StartupState> listener) {
    _listeners.add(listener);
    return () => _listeners.remove(listener);
  }

  VoidCallback onReady(VoidCallback callback) {
    if (_ready && !_disposed) callback();
    _readyCallbacks.add(callback);
    return () => _readyCallbacks.remove(callback);
  }

  void _notify() {
    for (final f in _listeners.toList()) {
      if (!_disposed && _listeners.contains(f)) f(state);
    }
  }

  void _warn(Object error) {
    if (_disposed) return;
    if (onWarning != null) {
      onWarning!(error);
    } else {
      debugPrint('Optional platform service failed (${error.runtimeType})');
    }
  }

  Future<void> _push() async {
    if (_pushReady) return;
    try {
      await (registerPush ?? getProvider(pushRegistrationBond).register)();
    } catch (e) {
      _warn(e);
    }
    if (!_disposed) {
      _pushReady = true;
      _notify();
    }
  }

  Future<void> _links() async {
    final route = onDeepLink;
    if (route == null) return;
    try {
      final lifecycle = getProvider(lifecycleBond);
      _detach = lifecycle.onUrlOpen(route);
      final url = (await lifecycle.getLaunchInfo())?.url;
      if (!_disposed && url != null) route(url);
    } catch (e) {
      _warn(e);
    }
  }

  Future<void> initialize() {
    if (_disposed) throw StateError('Platform app has been destroyed');
    return _pending ??= Future.microtask(_initialize);
  }

  Future<void> _initialize() async {
    try {
      if (_disposed) return;
      WidgetsFlutterBinding.ensureInitialized();
      await waitForDevice?.call();
      if (_disposed) return;
      _deviceReady = true;
      _notify();
      if (_disposed) return;
      await Future.wait([_push(), _links()]);
      if (_disposed) return;
      _ready = true;
      _notify();
      for (final f in _readyCallbacks.toList()) {
        if (!_disposed && _readyCallbacks.contains(f)) f();
      }
      if (!_disposed) await whenReady?.call();
    } catch (e) {
      _error = e;
      _notify();
      rethrow;
    }
  }

  void destroy() {
    _disposed = true;
    _detach?.call();
    _detach = null;
    _listeners.clear();
    _readyCallbacks.clear();
  }
}
