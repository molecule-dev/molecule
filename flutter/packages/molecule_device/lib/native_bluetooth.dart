import 'dart:async';
import 'dart:convert';

import 'package:flutter/foundation.dart';
import 'package:flutter_reactive_ble/flutter_reactive_ble.dart';
import 'package:molecule_core/molecule_core.dart';
import 'package:permission_handler/permission_handler.dart';

export 'package:flutter_reactive_ble/flutter_reactive_ble.dart'
    show
        BleStatus,
        ScanMode,
        DiscoveredDevice,
        Service,
        DeviceConnectionState,
        QualifiedCharacteristic;

/// Standard BLE GATT service UUIDs.
abstract final class StandardServices {
  static const genericAccess = '00001800-0000-1000-8000-00805f9b34fb';
  static const genericAttribute = '00001801-0000-1000-8000-00805f9b34fb';
  static const deviceInformation = '0000180a-0000-1000-8000-00805f9b34fb';
  static const battery = '0000180f-0000-1000-8000-00805f9b34fb';
  static const heartRate = '0000180d-0000-1000-8000-00805f9b34fb';
  static const healthThermometer = '00001809-0000-1000-8000-00805f9b34fb';
  static const bloodPressure = '00001810-0000-1000-8000-00805f9b34fb';
}

/// Standard BLE GATT characteristic UUIDs.
abstract final class StandardCharacteristics {
  static const deviceName = '00002a00-0000-1000-8000-00805f9b34fb';
  static const appearance = '00002a01-0000-1000-8000-00805f9b34fb';
  static const batteryLevel = '00002a19-0000-1000-8000-00805f9b34fb';
  static const manufacturerName = '00002a29-0000-1000-8000-00805f9b34fb';
  static const modelNumber = '00002a24-0000-1000-8000-00805f9b34fb';
  static const serialNumber = '00002a25-0000-1000-8000-00805f9b34fb';
  static const firmwareRevision = '00002a26-0000-1000-8000-00805f9b34fb';
  static const heartRateMeasurement = '00002a37-0000-1000-8000-00805f9b34fb';
}

enum BluetoothState {
  poweredOn,
  poweredOff,
  resetting,
  unauthorized,
  unsupported,
  unknown,
}

enum BluetoothPermissionStatus { granted, denied, prompt, limited, unsupported }

typedef BluetoothCapabilities = ({
  bool supported,
  BluetoothState state,
  bool canScan,
  bool canConnect,
  bool canWrite,
  bool canNotify,
});

/// Options for establishing a BLE connection.
class ConnectOptions {
  const ConnectOptions({this.timeout, this.autoConnect = false});

  final Duration? timeout;
  final bool autoConnect;
}

BluetoothState mapBleStatus(BleStatus status) => switch (status) {
  BleStatus.ready => BluetoothState.poweredOn,
  BleStatus.poweredOff => BluetoothState.poweredOff,
  BleStatus.unauthorized ||
  BleStatus.locationServicesDisabled => BluetoothState.unauthorized,
  BleStatus.unsupported => BluetoothState.unsupported,
  BleStatus.unknown => BluetoothState.unknown,
};

String bufferToHex(Uint8List bytes) =>
    bytes.map((b) => b.toRadixString(16).padLeft(2, '0')).join();
Uint8List hexToBuffer(String hex) => Uint8List.fromList([
  for (final match in RegExp(r'.{1,2}').allMatches(hex))
    int.parse(match[0]!, radix: 16),
]);
Uint8List stringToBuffer(String text) => utf8.encode(text);
String bufferToString(Uint8List bytes) =>
    utf8.decode(bytes, allowMalformed: true);

/// Expand a 16-bit (4-char) or 32-bit (8-char) short BLE UUID to 128-bit form.
String expandUuid(String shortUuid) {
  if (shortUuid.length == 4) {
    return '0000$shortUuid-0000-1000-8000-00805f9b34fb';
  }
  if (shortUuid.length == 8) {
    return '$shortUuid-0000-1000-8000-00805f9b34fb';
  }
  return shortUuid;
}

/// Normalize a UUID (short, dashed, or 32-char dashless) to lowercase dashed 128-bit form.
String normalizeUuid(String uuid) {
  final clean = uuid.toLowerCase().replaceAll('-', '');
  if (clean.length == 32) {
    return '${clean.substring(0, 8)}-${clean.substring(8, 12)}-'
        '${clean.substring(12, 16)}-${clean.substring(16, 20)}-'
        '${clean.substring(20)}';
  }
  return expandUuid(clean);
}

QualifiedCharacteristic characteristic(
  String device,
  String service,
  String id,
) => QualifiedCharacteristic(
  deviceId: device,
  serviceId: Uuid.parse(normalizeUuid(service)),
  characteristicId: Uuid.parse(normalizeUuid(id)),
);

abstract interface class BluetoothProvider {
  Stream<BleStatus> get state;
  Stream<DiscoveredDevice> scan({
    List<String> services,
    ScanMode mode,
    bool allowDuplicates,
    Duration? timeout,
  });
  Future<List<DiscoveredDevice>> scanOnce({
    List<String> services,
    Duration timeout,
  });
  Future<void> connect(
    String id, {
    Duration timeout,
    bool autoConnect,
    ConnectOptions? options,
  });
  Future<void> disconnect(String id);
  DeviceConnectionState connectionState(String id);
  Stream<String> get disconnections;
  Future<List<Service>> discoverServices(String id);
  Future<Uint8List> read(QualifiedCharacteristic key);
  Future<void> write(
    QualifiedCharacteristic key,
    Uint8List data, {
    bool withoutResponse,
  });
  Stream<Uint8List> notifications(QualifiedCharacteristic key);
  Future<BluetoothState> getState();
  Future<bool> isEnabled();
  Future<bool> requestEnable();
  Future<BluetoothPermissionStatus> getPermissionStatus();
  Future<BluetoothPermissionStatus> requestPermission();
  Future<BluetoothCapabilities> getCapabilities();
  VoidCallback onStateChange(ValueChanged<BluetoothState> callback);
  VoidCallback onDisconnect(String deviceId, VoidCallback callback);
  Future<bool> permission({bool request});
  Future<bool> openSettings();
  Future<void> dispose();
}

const bluetoothBond = Bond<BluetoothProvider>('bluetooth');

class NativeBluetooth implements BluetoothProvider {
  NativeBluetooth({
    FlutterReactiveBle? radio,
    Future<BluetoothPermissionStatus> Function({required bool request})?
    checkPermission,
    Future<bool> Function()? openSettingsHandler,
    Future<bool> Function()? enableHandler,
  }) : _radio = radio ?? FlutterReactiveBle(),
       _checkPermission = checkPermission,
       _openSettings = openSettingsHandler,
       _enableHandler = enableHandler;
  final FlutterReactiveBle _radio;
  final Future<BluetoothPermissionStatus> Function({required bool request})?
  _checkPermission;
  final Future<bool> Function()? _openSettings;
  final Future<bool> Function()? _enableHandler;
  final _links = <String, _Link>{};
  final _lost = StreamController<String>.broadcast();
  final _subscriptions = <StreamSubscription<Object?>>{};

  @override
  Stream<String> get disconnections => _lost.stream;
  @override
  Stream<BleStatus> get state => _radio.statusStream;
  @override
  Future<bool> openSettings() => _openSettings?.call() ?? openAppSettings();

  @override
  Future<BluetoothState> getState() async => mapBleStatus(_radio.status);

  @override
  Future<bool> isEnabled() async =>
      (await getState()) == BluetoothState.poweredOn;

  @override
  Future<bool> requestEnable() async {
    if (await isEnabled()) return true;
    if (_enableHandler != null) return _enableHandler();
    await openSettings();
    return isEnabled();
  }

  Future<BluetoothPermissionStatus> _queryPermission({
    required bool request,
  }) async {
    if (_checkPermission != null) {
      return _checkPermission(request: request);
    }
    final permissions = defaultTargetPlatform == TargetPlatform.android
        ? [Permission.bluetoothScan, Permission.bluetoothConnect]
        : [Permission.bluetooth];
    final result = request
        ? (await permissions.request()).values
        : await Future.wait(permissions.map((p) => p.status));
    if (result.every((s) => s.isGranted || s.isProvisional)) {
      return BluetoothPermissionStatus.granted;
    }
    if (result.any((s) => s.isPermanentlyDenied || s.isRestricted)) {
      return BluetoothPermissionStatus.denied;
    }
    if (result.any((s) => s.isLimited)) {
      return BluetoothPermissionStatus.limited;
    }
    return request
        ? BluetoothPermissionStatus.denied
        : BluetoothPermissionStatus.prompt;
  }

  @override
  Future<BluetoothPermissionStatus> getPermissionStatus() =>
      _queryPermission(request: false);

  @override
  Future<BluetoothPermissionStatus> requestPermission() =>
      _queryPermission(request: true);

  @override
  Future<bool> permission({bool request = false}) async =>
      (await (request ? requestPermission() : getPermissionStatus())) ==
      BluetoothPermissionStatus.granted;

  @override
  Future<BluetoothCapabilities> getCapabilities() async {
    final current = await getState();
    final supported = current != BluetoothState.unsupported;
    final ready = current == BluetoothState.poweredOn;
    return (
      supported: supported,
      state: current,
      canScan: ready,
      canConnect: ready,
      canWrite: ready,
      canNotify: ready,
    );
  }

  @override
  VoidCallback onStateChange(ValueChanged<BluetoothState> callback) {
    late final StreamSubscription<BluetoothState> sub;
    sub = state.map(mapBleStatus).listen(callback);
    _subscriptions.add(sub);
    return () {
      _subscriptions.remove(sub);
      unawaited(sub.cancel());
    };
  }

  @override
  VoidCallback onDisconnect(String deviceId, VoidCallback callback) {
    late final StreamSubscription<String> sub;
    sub = disconnections
        .where((id) => id == deviceId)
        .listen((_) => callback());
    _subscriptions.add(sub);
    return () {
      _subscriptions.remove(sub);
      unawaited(sub.cancel());
    };
  }

  @override
  Stream<DiscoveredDevice> scan({
    List<String> services = const [],
    ScanMode mode = ScanMode.balanced,
    bool allowDuplicates = false,
    Duration? timeout,
  }) {
    final seen = <String>{};
    late StreamController<DiscoveredDevice> controller;
    StreamSubscription<DiscoveredDevice>? sub;
    Timer? timer;
    Future<void> stop() async {
      timer?.cancel();
      await sub?.cancel();
    }

    final ids = services.map((s) => Uuid.parse(normalizeUuid(s))).toList();
    controller = StreamController(
      onListen: () {
        sub = _radio
            .scanForDevices(withServices: ids, scanMode: mode)
            .listen(
              (device) {
                if (allowDuplicates || seen.add(device.id))
                  controller.add(device);
              },
              onError: controller.addError,
              onDone: controller.close,
            );
        if (timeout != null) timer = Timer(timeout, controller.close);
      },
      onCancel: stop,
    );
    return controller.stream;
  }

  @override
  Future<List<DiscoveredDevice>> scanOnce({
    List<String> services = const [],
    Duration timeout = const Duration(seconds: 5),
  }) => scan(services: services, timeout: timeout).toList();

  @override
  DeviceConnectionState connectionState(String id) =>
      _links[id]?.state ?? DeviceConnectionState.disconnected;

  @override
  Future<void> connect(
    String id, {
    Duration timeout = const Duration(seconds: 15),
    bool autoConnect = false,
    ConnectOptions? options,
  }) async {
    if (_lost.isClosed) throw StateError('Bluetooth provider disposed');
    final current = _links[id];
    if (current != null) return current.ready.future;
    final effectiveAutoConnect = options?.autoConnect ?? autoConnect;
    final effectiveTimeout = effectiveAutoConnect
        ? options?.timeout
        : (options?.timeout ?? timeout);
    final link = _links[id] = _Link(autoConnect: effectiveAutoConnect);
    try {
      link.subscription = _radio
          .connectToDevice(id: id, connectionTimeout: effectiveTimeout)
          .listen(
            (event) {
              link.state = event.connectionState;
              if (link.state == DeviceConnectionState.connected &&
                  !link.ready.isCompleted)
                link.ready.complete();
              if (link.state == DeviceConnectionState.disconnected)
                _finish(id, link, event.failure);
            },
            onError: (Object error) => _finish(id, link, error),
            onDone: () => _finish(id, link, null),
          );
      if (effectiveTimeout != null) {
        await link.ready.future.timeout(effectiveTimeout);
      } else {
        await link.ready.future;
      }
    } catch (e) {
      if (_links[id] == link) {
        _links.remove(id);
        await link.subscription?.cancel();
      }
      rethrow;
    }
  }

  Future<void> _finish(String id, _Link link, Object? error) async {
    if (_links[id] != link) return;
    _links.remove(id);
    if (!link.ready.isCompleted) {
      link.ready.completeError(
        error ?? StateError('Disconnected before ready'),
      );
    } else if (!_lost.isClosed) {
      _lost.add(id);
    }
    await link.subscription?.cancel();
  }

  @override
  Future<void> disconnect(String id) async {
    final link = _links[id];
    if (link != null) await _finish(id, link, null);
  }

  @override
  Future<List<Service>> discoverServices(String id) async {
    await _radio.discoverAllServices(id);
    return _radio.getDiscoveredServices(id);
  }

  @override
  Future<Uint8List> read(QualifiedCharacteristic key) async =>
      Uint8List.fromList(await _radio.readCharacteristic(key));

  @override
  Future<void> write(
    QualifiedCharacteristic key,
    Uint8List data, {
    bool withoutResponse = false,
  }) => withoutResponse
      ? _radio.writeCharacteristicWithoutResponse(key, value: data)
      : _radio.writeCharacteristicWithResponse(key, value: data);

  @override
  Stream<Uint8List> notifications(QualifiedCharacteristic key) =>
      _radio.subscribeToCharacteristic(key).map(Uint8List.fromList);

  @override
  Future<void> dispose() async {
    final subs = _subscriptions.toList();
    _subscriptions.clear();
    await Future.wait(subs.map((s) => s.cancel()));
    await Future.wait(_links.keys.toList().map(disconnect));
    await _lost.close();
  }
}

class _Link {
  _Link({this.autoConnect = false});
  final bool autoConnect;
  DeviceConnectionState state = DeviceConnectionState.connecting;
  final ready = Completer<void>();
  StreamSubscription<ConnectionStateUpdate>? subscription;
}
