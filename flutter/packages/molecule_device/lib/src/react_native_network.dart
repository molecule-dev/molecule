import 'dart:async';

import 'package:flutter/foundation.dart' show VoidCallback;
import 'package:http/http.dart' as http;

import 'lifecycle.dart' show ConnectionType;
import 'network.dart';

/// Snapshot matching `@react-native-community/netinfo`'s `NetInfoState`.
class NetInfoSnapshot {
  const NetInfoSnapshot({
    required this.type,
    this.isConnected,
    this.cellularGeneration,
    this.isConnectionExpensive,
  });

  final String type;
  final bool? isConnected;
  final String? cellularGeneration;
  final bool? isConnectionExpensive;
}

/// Native bridge matching `@react-native-community/netinfo`.
abstract interface class ReactNativeNetInfoBridge {
  Future<NetInfoSnapshot> fetch();
  VoidCallback addEventListener(void Function(NetInfoSnapshot state) listener);
}

/// Configuration for [ReactNativeNetwork].
class ReactNativeNetworkConfig {
  ReactNativeNetworkConfig({
    Uri? connectivityCheckUrl,
    this.connectivityCheckTimeout = const Duration(seconds: 5),
  }) : connectivityCheckUrl =
           connectivityCheckUrl ??
           Uri.parse('https://clients3.google.com/generate_204');

  final Uri connectivityCheckUrl;
  final Duration connectivityCheckTimeout;
}

ConnectionType _mapNetInfoType(String type) => switch (type) {
  'wifi' => ConnectionType.wifi,
  'cellular' => ConnectionType.cellular,
  'ethernet' => ConnectionType.ethernet,
  'bluetooth' => ConnectionType.bluetooth,
  'vpn' => ConnectionType.vpn,
  'other' => ConnectionType.other,
  'none' => ConnectionType.none,
  _ => ConnectionType.unknown,
};

String? _mapCellularGeneration(String? gen) {
  if (gen == null || gen.isEmpty) return null;
  return switch (gen) {
    '2g' || '3g' || '4g' || '5g' => gen,
    _ => 'unknown',
  };
}

NetworkStatus _toNetworkStatus(NetInfoSnapshot snapshot) => NetworkStatus(
  _mapNetInfoType(snapshot.type),
  connected: snapshot.isConnected ?? false,
  cellularGeneration: snapshot.type == 'cellular'
      ? _mapCellularGeneration(snapshot.cellularGeneration)
      : null,
  isMetered: snapshot.isConnectionExpensive,
);

/// React Native network provider backed by `@react-native-community/netinfo`.
class ReactNativeNetwork implements NetworkProvider {
  ReactNativeNetwork(
    this.bridge, {
    ReactNativeNetworkConfig? config,
    http.Client? httpClient,
  }) : config = config ?? ReactNativeNetworkConfig(),
       _httpClient = httpClient {
    _controller = StreamController<NetworkStatus>.broadcast(
      onListen: _startListening,
      onCancel: _stopListening,
    );
  }

  final ReactNativeNetInfoBridge bridge;
  final ReactNativeNetworkConfig config;
  final http.Client? _httpClient;
  late final StreamController<NetworkStatus> _controller;
  VoidCallback? _unsubscribe;
  bool _disposed = false;

  void _startListening() {
    if (_disposed || _unsubscribe != null) return;
    _unsubscribe = bridge.addEventListener((snapshot) {
      if (!_disposed && !_controller.isClosed) {
        _controller.add(_toNetworkStatus(snapshot));
      }
    });
  }

  void _stopListening() {
    final unsub = _unsubscribe;
    _unsubscribe = null;
    unsub?.call();
  }

  @override
  Future<NetworkStatus> getStatus() async =>
      _toNetworkStatus(await bridge.fetch());

  @override
  Stream<NetworkStatus> get changes => _controller.stream;

  @override
  Future<bool> checkConnectivity([Uri? url]) async {
    final target = url ?? config.connectivityCheckUrl;
    final client = _httpClient ?? http.Client();
    try {
      final response = await client
          .head(target)
          .timeout(config.connectivityCheckTimeout);
      return (response.statusCode >= 200 && response.statusCode < 300) ||
          response.statusCode == 204;
    } catch (_) {
      return false;
    } finally {
      if (_httpClient == null) client.close();
    }
  }

  @override
  Future<NetworkCapabilities> getCapabilities() async => (
    supported: true,
    canDetectConnectionType: true,
    canDetectCellularGeneration: true,
    canEstimateSpeed: false,
    canDetectMetered: true,
  );

  Future<void> dispose() async {
    if (_disposed) return;
    _disposed = true;
    _stopListening();
    await _controller.close();
  }
}
