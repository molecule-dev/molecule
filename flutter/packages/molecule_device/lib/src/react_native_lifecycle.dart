import 'dart:async';

import 'package:flutter/foundation.dart';
import 'package:http/http.dart' as http;

import 'lifecycle.dart';
import 'power.dart';

/// Native bridge matching React Native `AppState` and `Linking`.
abstract interface class ReactNativeLifecycleBridge {
  String get currentAppState;
  VoidCallback addAppStateListener(
    String event,
    void Function(Object? payload) listener,
  );
  VoidCallback addLinkingListener(void Function(String url) listener);
  Future<String?> getInitialUrl();
}

/// Configuration for [ReactNativeLifecycle].
class ReactNativeLifecycleConfig {
  ReactNativeLifecycleConfig({
    this.trackUrlOpen = true,
    this.trackMemoryWarnings = true,
    Uri? connectivityCheckUrl,
    this.connectivityCheckTimeout = const Duration(seconds: 5),
  }) : connectivityCheckUrl =
           connectivityCheckUrl ??
           Uri.parse('https://clients3.google.com/generate_204');

  final bool trackUrlOpen;
  final bool trackMemoryWarnings;
  final Uri connectivityCheckUrl;
  final Duration connectivityCheckTimeout;
}

AppState _mapReactNativeAppState(String state) => switch (state) {
  'active' => AppState.active,
  'inactive' => AppState.inactive,
  'background' => AppState.background,
  _ => AppState.unknown,
};

/// React Native lifecycle provider backed by `AppState` and `Linking`.
class ReactNativeLifecycle implements LifecycleProvider {
  ReactNativeLifecycle(
    this.bridge, {
    ReactNativeLifecycleConfig? config,
    http.Client? httpClient,
    DateTime Function()? clock,
  }) : config = config ?? ReactNativeLifecycleConfig(),
       _httpClient = httpClient,
       _clock = clock ?? DateTime.now,
       _state = _mapReactNativeAppState(bridge.currentAppState) {
    _cleanups.add(
      bridge.addAppStateListener('change', (payload) {
        if (_closed || payload is! String) return;
        final previous = _state;
        final next = _mapReactNativeAppState(payload);
        _state = next;
        final change = (
          current: next,
          previous: previous,
          timestamp: _clock().millisecondsSinceEpoch,
        );
        for (final listener in _appStateListeners.toList()) {
          if (!_closed) listener(change);
        }
      }),
    );

    if (this.config.trackMemoryWarnings) {
      _cleanups.add(
        bridge.addAppStateListener('memoryWarning', (_) {
          if (_closed) return;
          for (final listener in _memoryListeners.toList()) {
            if (!_closed) listener();
          }
        }),
      );
    }

    if (this.config.trackUrlOpen) {
      _cleanups.add(
        bridge.addLinkingListener((rawUrl) {
          if (_closed || rawUrl.isEmpty) return;
          final uri = Uri.tryParse(rawUrl);
          if (uri == null) return;
          for (final listener in _urlListeners.toList()) {
            if (!_closed) listener(uri);
          }
        }),
      );
    }
  }

  final ReactNativeLifecycleBridge bridge;
  final ReactNativeLifecycleConfig config;
  final http.Client? _httpClient;
  final DateTime Function() _clock;

  AppState _state;
  bool _closed = false;
  final _cleanups = <VoidCallback>[];
  final _appStateListeners = <ValueChanged<StateChange>>{};
  final _networkListeners = <ValueChanged<NetworkState>>{};
  final _batteryListeners = <ValueChanged<PowerStatus>>{};
  final _terminateListeners = <VoidCallback>{};
  final _urlListeners = <ValueChanged<Uri>>{};
  final _memoryListeners = <VoidCallback>{};

  @override
  AppState getAppState() => _state;

  @override
  Future<NetworkState> getNetworkState() async {
    final client = _httpClient ?? http.Client();
    try {
      final response = await client
          .head(config.connectivityCheckUrl)
          .timeout(config.connectivityCheckTimeout);
      final ok =
          (response.statusCode >= 200 && response.statusCode < 300) ||
          response.statusCode == 204;
      return (
        connected: ok,
        connectionType: ConnectionType.unknown,
        isExpensive: null,
      );
    } catch (_) {
      return (
        connected: false,
        connectionType: ConnectionType.unknown,
        isExpensive: null,
      );
    } finally {
      if (_httpClient == null) client.close();
    }
  }

  @override
  Future<PowerStatus?> getBatteryState() async => null;

  @override
  Future<LaunchInfo?> getLaunchInfo() async {
    try {
      final initialUrl = await bridge.getInitialUrl();
      return LaunchInfo(
        coldStart: true,
        url: initialUrl == null ? null : Uri.tryParse(initialUrl),
      );
    } catch (_) {
      return null;
    }
  }

  VoidCallback _register<T>(Set<T> set, T listener) {
    if (_closed) throw StateError('Lifecycle disposed');
    set.add(listener);
    return () => set.remove(listener);
  }

  @override
  VoidCallback onAppStateChange(ValueChanged<StateChange> listener) =>
      _register(_appStateListeners, listener);

  @override
  VoidCallback onNetworkChange(ValueChanged<NetworkState> listener) =>
      _register(_networkListeners, listener);

  @override
  VoidCallback onBatteryChange(ValueChanged<PowerStatus> listener) =>
      _register(_batteryListeners, listener);

  @override
  VoidCallback onTerminate(VoidCallback listener) =>
      _register(_terminateListeners, listener);

  @override
  VoidCallback onUrlOpen(ValueChanged<Uri> listener) =>
      _register(_urlListeners, listener);

  @override
  VoidCallback onMemoryWarning(VoidCallback listener) =>
      _register(_memoryListeners, listener);

  @override
  void destroy() {
    if (_closed) return;
    _closed = true;
    for (final cleanup in _cleanups) {
      cleanup();
    }
    _cleanups.clear();
    _appStateListeners.clear();
    _networkListeners.clear();
    _batteryListeners.clear();
    _terminateListeners.clear();
    _urlListeners.clear();
    _memoryListeners.clear();
  }
}
