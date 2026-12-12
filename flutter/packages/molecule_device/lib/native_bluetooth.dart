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

String bufferToHex(Uint8List bytes) =>
    bytes.map((b) => b.toRadixString(16).padLeft(2, '0')).join();
Uint8List hexToBuffer(String hex) => Uint8List.fromList([
  for (final match in RegExp(r'.{1,2}').allMatches(hex))
    int.parse(match[0]!, radix: 16),
]);
Uint8List stringToBuffer(String text) => utf8.encode(text);
String bufferToString(Uint8List bytes) =>
    utf8.decode(bytes, allowMalformed: true);
String normalizeUuid(String uuid) {
  final parsed = Uuid.parse(uuid);
  return parsed.data.length == 4
      ? '$parsed-0000-1000-8000-00805f9b34fb'
      : parsed.expanded.toString();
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
  Future<void> connect(String id, {Duration timeout});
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
  Future<bool> permission({bool request});
  Future<bool> openSettings();
  Future<void> dispose();
}

const bluetoothBond = Bond<BluetoothProvider>('bluetooth');

class NativeBluetooth implements BluetoothProvider {
  NativeBluetooth({FlutterReactiveBle? radio})
    : _radio = radio ?? FlutterReactiveBle();
  final FlutterReactiveBle _radio;
  final _links = <String, _Link>{};
  final _lost = StreamController<String>.broadcast();
  Stream<String> get disconnections => _lost.stream;
  Stream<BleStatus> get state => _radio.statusStream;
  Future<bool> openSettings() => openAppSettings();
  Future<bool> permission({bool request = false}) async {
    final permissions = defaultTargetPlatform == TargetPlatform.android
        ? [Permission.bluetoothScan, Permission.bluetoothConnect]
        : [Permission.bluetooth];
    final result = request
        ? (await permissions.request()).values
        : await Future.wait(permissions.map((p) => p.status));
    return result.every((s) => s.isGranted);
  }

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

  Future<List<DiscoveredDevice>> scanOnce({
    List<String> services = const [],
    Duration timeout = const Duration(seconds: 5),
  }) => scan(services: services, timeout: timeout).toList();
  DeviceConnectionState connectionState(String id) =>
      _links[id]?.state ?? DeviceConnectionState.disconnected;
  Future<void> connect(
    String id, {
    Duration timeout = const Duration(seconds: 15),
  }) async {
    if (_lost.isClosed) throw StateError('Bluetooth provider disposed');
    final current = _links[id];
    if (current != null) return current.ready.future;
    final link = _links[id] = _Link();
    try {
      link.subscription = _radio
          .connectToDevice(id: id, connectionTimeout: timeout)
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
      await link.ready.future.timeout(timeout);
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
    } else {
      _lost.add(id);
    }
    await link.subscription?.cancel();
  }

  Future<void> disconnect(String id) async {
    final link = _links[id];
    if (link != null) await _finish(id, link, null);
  }

  Future<List<Service>> discoverServices(String id) async {
    await _radio.discoverAllServices(id);
    return _radio.getDiscoveredServices(id);
  }

  Future<Uint8List> read(QualifiedCharacteristic key) async =>
      Uint8List.fromList(await _radio.readCharacteristic(key));
  Future<void> write(
    QualifiedCharacteristic key,
    Uint8List data, {
    bool withoutResponse = false,
  }) => withoutResponse
      ? _radio.writeCharacteristicWithoutResponse(key, value: data)
      : _radio.writeCharacteristicWithResponse(key, value: data);
  Stream<Uint8List> notifications(QualifiedCharacteristic key) =>
      _radio.subscribeToCharacteristic(key).map(Uint8List.fromList);
  Future<void> dispose() async {
    await Future.wait(_links.keys.toList().map(disconnect));
    await _lost.close();
  }
}

class _Link {
  DeviceConnectionState state = DeviceConnectionState.connecting;
  final ready = Completer<void>();
  StreamSubscription<ConnectionStateUpdate>? subscription;
}
