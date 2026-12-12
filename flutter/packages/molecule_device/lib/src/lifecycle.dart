import 'dart:async';

import 'package:flutter/services.dart';
import 'package:flutter/widgets.dart';
import 'package:molecule_core/molecule_core.dart';

import 'device.dart';
import 'power.dart';

enum AppState { active, inactive, background, unknown }

enum ConnectionType {
  wifi,
  cellular,
  ethernet,
  bluetooth,
  vpn,
  other,
  none,
  unknown,
}

typedef StateChange = ({AppState current, AppState previous, int timestamp});
typedef NetworkState = ({
  bool connected,
  ConnectionType connectionType,
  bool? isExpensive,
});

class LaunchInfo {
  const LaunchInfo({
    required this.coldStart,
    this.url,
    this.notification,
    this.extras = const {},
  });
  final bool coldStart;
  final Uri? url;
  final Object? notification;
  final Map<String, Object?> extras;
}

const lifecycleBond = Bond<LifecycleProvider>('lifecycle');

abstract interface class LifecycleProvider {
  AppState getAppState();
  Future<NetworkState> getNetworkState();
  Future<PowerStatus?> getBatteryState();
  Future<LaunchInfo?> getLaunchInfo();
  VoidCallback onAppStateChange(ValueChanged<StateChange> listener);
  VoidCallback onNetworkChange(ValueChanged<NetworkState> listener);
  VoidCallback onBatteryChange(ValueChanged<PowerStatus> listener);
  VoidCallback onTerminate(VoidCallback listener);
  VoidCallback onUrlOpen(ValueChanged<Uri> listener);
  VoidCallback onMemoryWarning(VoidCallback listener);
  void destroy();
}

AppState _convert(AppLifecycleState? state) => switch (state) {
  AppLifecycleState.resumed => AppState.active,
  AppLifecycleState.inactive => AppState.inactive,
  AppLifecycleState.paused || AppLifecycleState.hidden => AppState.background,
  _ => AppState.unknown,
};

NetworkState _network(Set<Transport> types) {
  final type = types.isEmpty
      ? ConnectionType.none
      : types.contains(Transport.ethernet)
      ? ConnectionType.ethernet
      : types.contains(Transport.wifi)
      ? ConnectionType.wifi
      : types.contains(Transport.mobile)
      ? ConnectionType.cellular
      : ConnectionType.unknown;
  return (
    connected: types.isNotEmpty,
    connectionType: type,
    isExpensive: type == ConnectionType.cellular ? true : null,
  );
}

/// Forwards route notifications without consuming them, leaving routing to the app.
class FlutterLifecycle
    with WidgetsBindingObserver
    implements LifecycleProvider {
  FlutterLifecycle({
    DeviceProvider? network,
    this.trackUrlOpen = true,
    this.trackMemoryWarnings = true,
    this.connectivityCheck,
    this.connectivityCheckTimeout = const Duration(seconds: 5),
    PowerProvider? power,
    LaunchInfo? launch,
    DateTime Function()? clock,
  }) : _networkProvider = network ?? getProvider(device),
       _power = power ?? get(batteryBond),
       _clock = clock ?? DateTime.now,
       _state = _convert(WidgetsBinding.instance.lifecycleState),
       _launch =
           launch ??
           LaunchInfo(
             coldStart: true,
             url: Uri.tryParse(
               WidgetsBinding.instance.platformDispatcher.defaultRouteName,
             ),
           ) {
    WidgetsBinding.instance.addObserver(this);
  }
  final bool trackUrlOpen, trackMemoryWarnings;
  final Future<bool> Function()? connectivityCheck;
  final Duration connectivityCheckTimeout;
  final DeviceProvider _networkProvider;
  final PowerProvider? _power;
  final DateTime Function() _clock;
  final LaunchInfo _launch;
  AppState _state;
  bool _closed = false;
  final _listeners = <VoidCallback>{};
  final _states = StreamController<StateChange>.broadcast(sync: true);
  final _urls = StreamController<Uri>.broadcast(sync: true);
  final _terminations = StreamController<void>.broadcast(sync: true);
  final _warnings = StreamController<void>.broadcast(sync: true);
  VoidCallback _subscribe<T>(Stream<T> source, ValueChanged<T> listener) {
    if (_closed) throw StateError('Lifecycle disposed');
    final subscription = source.listen(listener);
    void cancel() {
      if (_listeners.remove(cancel)) unawaited(subscription.cancel());
    }

    _listeners.add(cancel);
    return cancel;
  }

  @override
  AppState getAppState() => _state;
  @override
  Future<NetworkState> getNetworkState() async {
    final probe = connectivityCheck;
    if (probe == null) return _network(await _networkProvider.network());
    var online = false;
    try {
      online = await probe().timeout(connectivityCheckTimeout);
    } on Exception {
      online = false;
    }
    return (
      connected: online,
      connectionType: ConnectionType.unknown,
      isExpensive: null,
    );
  }

  @override
  Future<PowerStatus?> getBatteryState() async {
    try {
      return await _power?.status();
    } on MissingPluginException {
      return null;
    } on UnsupportedError {
      return null;
    }
  }

  @override
  Future<LaunchInfo> getLaunchInfo() async => _launch;
  @override
  VoidCallback onAppStateChange(ValueChanged<StateChange> listener) =>
      _subscribe(_states.stream, listener);
  @override
  VoidCallback onNetworkChange(ValueChanged<NetworkState> listener) =>
      _subscribe(_networkProvider.changes.map(_network).distinct(), listener);
  @override
  VoidCallback onBatteryChange(ValueChanged<PowerStatus> listener) =>
      _subscribe(
        _power?.changes ?? const Stream<PowerStatus>.empty(),
        listener,
      );
  @override
  VoidCallback onTerminate(VoidCallback listener) =>
      _subscribe(_terminations.stream, (_) => listener());
  @override
  VoidCallback onUrlOpen(ValueChanged<Uri> listener) =>
      _subscribe(_urls.stream, listener);
  @override
  VoidCallback onMemoryWarning(VoidCallback listener) =>
      _subscribe(_warnings.stream, (_) => listener());
  @override
  void didHaveMemoryPressure() {
    if (!_closed && trackMemoryWarnings) _warnings.add(null);
  }

  @override
  Future<bool> didPushRouteInformation(
    RouteInformation routeInformation,
  ) async {
    if (!_closed && trackUrlOpen) _urls.add(routeInformation.uri);
    return false;
  }

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    if (_closed) return;
    final previous = _state;
    _state = _convert(state);
    if (previous != _state)
      _states.add((
        current: _state,
        previous: previous,
        timestamp: _clock().millisecondsSinceEpoch,
      ));
    if (!_closed && state == AppLifecycleState.detached)
      _terminations.add(null);
  }

  @override
  void destroy() {
    if (_closed) return;
    _closed = true;
    WidgetsBinding.instance.removeObserver(this);
    for (final cancel in _listeners.toList()) {
      cancel();
    }
    // A listener can dispose during synchronous event delivery.
    scheduleMicrotask(() {
      _warnings.close();
      _urls.close();
      _states.close();
      _terminations.close();
    });
  }
}
