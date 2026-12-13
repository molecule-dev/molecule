import 'dart:async';

import 'package:flutter/foundation.dart';

import 'capacitor.dart';
import 'lifecycle.dart';
import 'power.dart';

class CapacitorLifecycle implements LifecycleProvider {
  CapacitorLifecycle._(
    this.app,
    this.network,
    this._state,
    this.online,
    this.url,
    this.power,
    this.clock,
  );
  final CapacitorEvents? app, network;
  AppState _state;
  final bool Function() online;
  final Uri? url;
  final PowerProvider? power;
  final DateTime Function() clock;
  final _removers = <RemovePluginListener>[];
  final _stateListeners = <ValueChanged<StateChange>>{};
  final _networkListeners = <ValueChanged<NetworkState>>{};
  final _batteryListeners = <ValueChanged<PowerStatus>>{};
  final _urls = <ValueChanged<Uri>>{};
  final _terminate = <VoidCallback>{};
  bool _closed = false;
  static Future<CapacitorLifecycle> open({
    CapacitorEvents? app,
    CapacitorEvents? network,
    PowerProvider? power,
    required bool Function() online,
    Uri? url,
    bool hidden = false,
    DateTime Function()? clock,
    VoidCallback Function(VoidCallback)? pageHide,
  }) async {
    final provider = CapacitorLifecycle._(
      app,
      network,
      hidden ? AppState.background : AppState.active,
      online,
      url,
      power,
      clock ?? DateTime.now,
    );
    try {
      if (app != null) {
        provider._removers.add(
          await app.listen('appStateChange', provider._change),
        );
        provider._removers.add(
          await app.listen('appUrlOpen', (event) {
            final raw = event['url'];
            if (raw is String && raw.isNotEmpty) {
              final uri = Uri.tryParse(raw);
              if (uri != null) provider._emit(provider._urls, uri);
            }
          }),
        );
      }
      if (network != null)
        provider._removers.add(
          await network.listen(
            'networkStatusChange',
            (data) => provider._emit(provider._networkListeners, _map(data)),
          ),
        );
      if (power != null) {
        final sub = power.changes.listen(
          (value) => provider._emit(provider._batteryListeners, value),
        );
        provider._removers.add(sub.cancel);
      }
      if (pageHide != null) {
        final remove = pageHide(() {
          for (final f in provider._terminate.toList()) {
            if (!provider._closed) f();
          }
        });
        provider._removers.add(() async => remove());
      }
      return provider;
    } catch (_) {
      await provider.close();
      rethrow;
    }
  }

  void _emit<T>(Set<ValueChanged<T>> listeners, T data) {
    for (final f in listeners.toList()) {
      if (!_closed) f(data);
    }
  }

  void _change(Map<String, Object?> data) {
    final next = data['isActive'] == true
        ? AppState.active
        : AppState.background;
    if (_state == next || _closed) return;
    final previous = _state;
    _state = next;
    _emit(_stateListeners, (
      previous: previous,
      current: next,
      timestamp: clock().millisecondsSinceEpoch,
    ));
  }

  static NetworkState _map(Map<String, Object?> data) {
    final type = switch (data['connectionType']?.toString().toLowerCase()) {
      'wifi' => ConnectionType.wifi,
      'cellular' => ConnectionType.cellular,
      'ethernet' => ConnectionType.ethernet,
      'none' => ConnectionType.none,
      _ => ConnectionType.unknown,
    };
    return (
      connected: data['connected'] == true,
      connectionType: type,
      isExpensive: type == ConnectionType.cellular,
    );
  }

  @override
  AppState getAppState() => _state;
  @override
  Future<NetworkState> getNetworkState() async {
    if (network != null) return _map(await network!.call('getStatus'));
    final connected = online();
    return (
      connected: connected,
      connectionType: connected ? ConnectionType.unknown : ConnectionType.none,
      isExpensive: null,
    );
  }

  @override
  Future<PowerStatus?> getBatteryState() async {
    try {
      return await power?.status();
    } catch (_) {
      return null;
    }
  }

  @override
  Future<LaunchInfo?> getLaunchInfo() async {
    if (app == null)
      return url == null ? null : LaunchInfo(coldStart: true, url: url);
    final raw = (await app!.call('getLaunchUrl'))['url'];
    return LaunchInfo(
      coldStart: true,
      url: raw is String ? Uri.tryParse(raw) : null,
    );
  }

  VoidCallback _watch<T>(Set<T> listeners, T listener) {
    if (_closed) throw StateError('Lifecycle disposed');
    listeners.add(listener);
    return () => listeners.remove(listener);
  }

  @override
  VoidCallback onAppStateChange(ValueChanged<StateChange> listener) =>
      _watch(_stateListeners, listener);
  @override
  VoidCallback onUrlOpen(ValueChanged<Uri> listener) => _watch(_urls, listener);
  @override
  VoidCallback onNetworkChange(ValueChanged<NetworkState> listener) =>
      _watch(_networkListeners, listener);
  @override
  VoidCallback onBatteryChange(ValueChanged<PowerStatus> listener) =>
      _watch(_batteryListeners, listener);
  @override
  VoidCallback onTerminate(VoidCallback listener) =>
      _watch(_terminate, listener);
  // Capacitor App has no memory warning event.
  @override
  VoidCallback onMemoryWarning(VoidCallback listener) => () {};
  @override
  void destroy() => unawaited(close());
  Future<void> close() async {
    if (_closed) return;
    _closed = true;
    _stateListeners.clear();
    _networkListeners.clear();
    _batteryListeners.clear();
    _urls.clear();
    _terminate.clear();
    await Future.wait([for (final remove in _removers) Future.sync(remove)]);
    _removers.clear();
  }
}
