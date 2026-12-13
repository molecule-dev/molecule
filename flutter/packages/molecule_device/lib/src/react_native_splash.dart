import 'dart:async';

import 'package:flutter/foundation.dart';

import 'splash.dart';

/// Native bridge matching `expo-splash-screen`.
abstract interface class ReactNativeSplashBridge {
  Future<bool> preventAutoHideAsync();
  Future<bool> hideAsync();
}

/// Configuration for [ReactNativeSplash].
class ReactNativeSplashConfig {
  const ReactNativeSplashConfig({this.preventAutoHide = true});

  final bool preventAutoHide;
}

/// React Native splash screen provider backed by `expo-splash-screen`.
class ReactNativeSplash extends ChangeNotifier implements SplashScreenProvider {
  ReactNativeSplash(
    this.bridge, {
    this.rnConfig = const ReactNativeSplashConfig(),
    SplashConfig config = const SplashConfig(),
  }) : _config = config {
    if (rnConfig.preventAutoHide) {
      unawaited(bridge.preventAutoHideAsync().catchError((Object _) => false));
    }
  }

  final ReactNativeSplashBridge bridge;
  final ReactNativeSplashConfig rnConfig;
  SplashConfig _config;
  bool _visible = true;
  bool _animating = false;
  bool _showing = true;

  @override
  SplashCapabilities get capabilities => (
    supported: true,
    spinnerSupported: false,
    configurable: false,
    dynamicBackground: false,
  );

  @override
  bool get visible => _visible;

  @override
  bool get animating => _animating;

  @override
  bool get showing => _showing;

  @override
  SplashConfig get config => _config;

  @override
  Duration get transition => Duration.zero;

  @override
  void configure(SplashConfig config) {
    _config = config;
    notifyListeners();
  }

  @override
  Future<void> show({
    bool? autoHide,
    Duration? duration,
    Duration? fadeIn,
    Duration? fadeOut,
  }) async {
    await bridge.preventAutoHideAsync();
    _visible = true;
    _showing = true;
    notifyListeners();
  }

  @override
  Future<void> hide({Duration? fadeOut}) async {
    _animating = true;
    _showing = false;
    notifyListeners();
    try {
      await bridge.hideAsync();
      _visible = false;
    } finally {
      _animating = false;
      notifyListeners();
    }
  }
}
