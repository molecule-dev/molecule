import 'dart:async';

import 'package:http/http.dart' as http;
import 'package:molecule_core/molecule_core.dart';

import 'device.dart';
import 'lifecycle.dart';
import 'transitions.dart';

class NetworkStatus {
  const NetworkStatus(
    this.type, {
    bool? connected,
    this.isMetered,
    this.saveData,
    this.cellularGeneration,
    this.airplaneMode,
    this.downlinkSpeed,
    this.uplinkSpeed,
    this.rtt,
  }) : _connected = connected;
  final bool? _connected;
  final ConnectionType type;
  final bool? isMetered, saveData, airplaneMode;
  final String? cellularGeneration;
  final double? downlinkSpeed, uplinkSpeed;
  final Duration? rtt;
  bool get connected => _connected ?? type != ConnectionType.none;
  bool get suitableForLargeDownload =>
      connected &&
      isMetered != true &&
      saveData != true &&
      type != ConnectionType.cellular;
  String get description => t(
    'network.${type.name}',
    defaultValue: switch (type) {
      ConnectionType.wifi => 'Wi-Fi',
      ConnectionType.cellular => 'Cellular',
      ConnectionType.ethernet => 'Ethernet',
      ConnectionType.bluetooth => 'Bluetooth',
      ConnectionType.vpn => 'VPN',
      ConnectionType.none => 'Disconnected',
      ConnectionType.other => 'Other',
      ConnectionType.unknown => 'Unknown',
    },
  );
  factory NetworkStatus.fromTransports(Set<Transport> types) {
    final type = types.isEmpty
        ? ConnectionType.none
        : types.contains(Transport.ethernet)
        ? ConnectionType.ethernet
        : types.contains(Transport.wifi)
        ? ConnectionType.wifi
        : types.contains(Transport.mobile)
        ? ConnectionType.cellular
        : types.contains(Transport.bluetooth)
        ? ConnectionType.bluetooth
        : types.contains(Transport.vpn)
        ? ConnectionType.vpn
        : ConnectionType.other;
    return NetworkStatus(type);
  }
}

typedef NetworkChange = ({
  NetworkStatus current,
  NetworkStatus previous,
  bool connectivityChanged,
  bool connectionTypeChanged,
});
typedef NetworkCapabilities = ({
  bool supported,
  bool canDetectConnectionType,
  bool canDetectCellularGeneration,
  bool canEstimateSpeed,
  bool canDetectMetered,
});

abstract interface class NetworkProvider {
  Future<NetworkStatus> getStatus();
  Stream<NetworkStatus> get changes;
  Future<bool> checkConnectivity([Uri? url]);
  Future<NetworkCapabilities> getCapabilities();
}

const networkBond = Bond<NetworkProvider>('network');

class NativeNetwork implements NetworkProvider {
  NativeNetwork({
    DeviceProvider? source,
    this.probe,
    this.timeout = const Duration(seconds: 5),
  }) : _device = source ?? getProvider(device);
  final DeviceProvider _device;
  final Uri? probe;
  final Duration timeout;
  @override
  Future<NetworkStatus> getStatus() async =>
      NetworkStatus.fromTransports(await _device.network());
  @override
  Stream<NetworkStatus> get changes => _device.changes
      .map(NetworkStatus.fromTransports)
      .distinct((a, b) => a.type == b.type);
  @override
  Future<NetworkCapabilities> getCapabilities() async {
    var supported = true;
    try {
      await getStatus();
    } catch (_) {
      supported = false;
    }
    return (
      supported: supported,
      canDetectConnectionType: supported,
      canDetectCellularGeneration: false,
      canEstimateSpeed: false,
      canDetectMetered: false,
    );
  }

  @override
  Future<bool> checkConnectivity([Uri? url]) async {
    if (!(await getStatus()).connected) return false;
    final target = url ?? probe;
    if (target == null) return true;
    final client = http.Client();
    try {
      final response = await client.head(target).timeout(timeout);
      return response.statusCode >= 200 && response.statusCode < 400;
    } on TimeoutException {
      return false;
    } on http.ClientException {
      return false;
    } finally {
      client.close();
    }
  }
}

extension ConnectivityActions on NetworkProvider {
  Future<bool> isConnected() async => (await getStatus()).connected;
  Future<ConnectionType> getConnectionType() async => (await getStatus()).type;
  Stream<NetworkChange> get events => transitions(getStatus, changes).map(
    (pair) => (
      current: pair.current,
      previous: pair.previous,
      connectivityChanged: pair.current.connected != pair.previous.connected,
      connectionTypeChanged: pair.current.type != pair.previous.type,
    ),
  );
  StreamSubscription<NetworkChange> onChange(
    void Function(NetworkChange) listener,
  ) => events.listen(listener);
  StreamSubscription<NetworkChange> onOnline(void Function() listener) => events
      .where((e) => e.connectivityChanged && e.current.connected)
      .listen((_) => listener());
  StreamSubscription<NetworkChange> onOffline(void Function() listener) =>
      events
          .where((e) => e.connectivityChanged && !e.current.connected)
          .listen((_) => listener());
  Future<bool> waitForConnection({
    Duration timeout = const Duration(seconds: 30),
    Duration interval = const Duration(seconds: 1),
  }) async {
    final clock = Stopwatch()..start();
    while (true) {
      try {
        if (await isConnected().timeout(
          timeout - clock.elapsed > Duration.zero
              ? timeout - clock.elapsed
              : Duration.zero,
        ))
          return true;
      } on Exception {
        // Retry transient platform and connectivity errors within the original timeout.
      }
      final left = timeout - clock.elapsed;
      if (left <= Duration.zero) return false;
      await Future<void>.delayed(left < interval ? left : interval);
    }
  }

  Future<T> whenOnline<T>(
    FutureOr<T> Function() task, {
    Duration timeout = const Duration(seconds: 30),
  }) async {
    if (!await waitForConnection(timeout: timeout))
      throw TimeoutException(
        t(
          'network.error.connectionTimeout',
          defaultValue: 'Network connection timeout',
        ),
      );
    return task();
  }
}

/// Queues operations before dispatch. A failed operation is never replayed.
class NetworkQueue {
  NetworkQueue(
    this.network, {
    this.queueOffline = false,
    this.onOffline,
    this.onReconnect,
  }) {
    _subscription = network.changes.listen(
      (status) => _update(status.connected),
      onError: (Object error) {
        _fail(error);
      },
    );
  }
  final NetworkProvider network;
  final bool queueOffline;
  final void Function()? onOffline, onReconnect;
  late final StreamSubscription<NetworkStatus> _subscription;
  final _waiting = <({void Function() run, void Function(Object) fail})>[];
  bool? _online;
  bool _closed = false;
  int _epoch = 0;
  void _update(bool value) {
    if (_closed) return;
    _epoch++;
    final old = _online;
    _online = value;
    if (!value) {
      if (old != false) onOffline?.call();
      return;
    }
    if (old == false) onReconnect?.call();
    final tasks = _waiting.toList();
    _waiting.clear();
    for (final task in tasks) {
      task.run();
    }
  }

  Future<T> run<T>(FutureOr<T> Function() task) async {
    if (_closed) throw StateError('Queue closed');
    final epoch = _epoch;
    final online = await network.isConnected();
    if (_closed) throw StateError('Queue closed');
    if (epoch == _epoch) _update(online);
    if (_online == true) return task();
    if (!queueOffline)
      throw StateError(
        t('network.error.unavailable', defaultValue: 'Network unavailable'),
      );
    final completer = Completer<T>();
    _waiting.add((
      run: () => completer.complete(Future.sync(task)),
      fail: completer.completeError,
    ));
    return completer.future;
  }

  void _fail(Object error) {
    for (final task in _waiting) {
      task.fail(error);
    }
    _waiting.clear();
  }

  Future<void> close() async {
    _closed = true;
    _fail(StateError('Queue closed'));
    await _subscription.cancel();
  }
}

typedef NetInfoSnapshot = Map<Object?, Object?>;

/// Adapter for hybrid hosts exposing NetInfo snapshots and a broadcast event
/// stream. Connectivity can change independently of the active transport.
class NetInfoNetwork implements NetworkProvider {
  NetInfoNetwork({
    required this.fetch,
    required Stream<NetInfoSnapshot> updates,
    Uri? probe,
    this.timeout = const Duration(seconds: 5),
  }) : probe = probe ?? Uri.https('clients3.google.com', '/generate_204'),
       changes = updates.map(decode) {
    if (!updates.isBroadcast)
      throw ArgumentError('NetInfo updates must be a broadcast stream');
  }
  final Future<NetInfoSnapshot> Function() fetch;
  final Uri probe;
  final Duration timeout;
  @override
  final Stream<NetworkStatus> changes;
  Future<NetworkStatus>? _pending;
  @override
  Future<NetworkStatus> getStatus() =>
      _pending ??= Future.sync(fetch).then(decode).whenComplete(() {
        _pending = null;
      });

  static NetworkStatus decode(NetInfoSnapshot raw) {
    final type =
        ConnectionType.values.where((t) => t.name == raw['type']).firstOrNull ??
        ConnectionType.unknown;
    final details = raw['details'];
    final data = details is NetInfoSnapshot
        ? details
        : const <Object?, Object?>{};
    final generation = data['cellularGeneration'];
    final expense = data['isConnectionExpensive'];
    return NetworkStatus(
      type,
      connected: raw['isConnected'] == true,
      isMetered: expense is bool ? expense : null,
      cellularGeneration:
          type != ConnectionType.cellular ||
              generation == null ||
              generation == ''
          ? null
          : const {'2g', '3g', '4g', '5g'}.contains(generation)
          ? generation as String
          : 'unknown',
    );
  }

  @override
  Future<NetworkCapabilities> getCapabilities() async => (
    supported: true,
    canDetectConnectionType: true,
    canDetectCellularGeneration: true,
    canDetectMetered: true,
    canEstimateSpeed: false,
  );
  @override
  Future<bool> checkConnectivity([Uri? url]) async {
    final client = http.Client();
    try {
      final response = await client.head(url ?? probe).timeout(timeout);
      return response.statusCode >= 200 && response.statusCode < 300;
    } on Exception {
      return false;
    } finally {
      client.close();
    }
  }
}
