import 'dart:async';
import 'dart:typed_data';

import 'package:flutter_test/flutter_test.dart';
import 'package:flutter_reactive_ble/flutter_reactive_ble.dart';
import 'package:molecule_device/native_bluetooth.dart';

class _Radio extends Fake implements FlutterReactiveBle {
  final link = StreamController<ConnectionStateUpdate>();
  final scans = StreamController<DiscoveredDevice>();
  List<Uuid>? filters;
  int connections = 0;
  Stream<DiscoveredDevice> scanForDevices({
    required List<Uuid> withServices,
    ScanMode scanMode = ScanMode.balanced,
    bool requireLocationServicesEnabled = true,
  }) {
    filters = withServices;
    return scans.stream;
  }

  Stream<ConnectionStateUpdate> connectToDevice({
    required String id,
    Map<Uuid, List<Uuid>>? servicesWithCharacteristicsToDiscover,
    Duration? connectionTimeout,
  }) {
    connections++;
    return link.stream;
  }

  void emit(DeviceConnectionState state) => link.add(
    ConnectionStateUpdate(deviceId: 'D', connectionState: state, failure: null),
  );
  List<int>? sent;
  Future<void> writeCharacteristicWithoutResponse(
    QualifiedCharacteristic characteristic, {
    required List<int> value,
  }) async {
    sent = value;
  }

  Future<List<int>> readCharacteristic(
    QualifiedCharacteristic characteristic,
  ) async => [12, 255];
  Stream<List<int>> subscribeToCharacteristic(
    QualifiedCharacteristic characteristic,
  ) => Stream.value([44]);
}

void main() {
  late _Radio radio;
  late NativeBluetooth ble;
  setUp(() {
    radio = _Radio();
    ble = NativeBluetooth(radio: radio);
  });
  tearDown(() async {
    await ble.dispose();
    unawaited(radio.link.close());
    unawaited(radio.scans.close());
  });
  test('BLE scan normalizes filters, deduplicates IDs and stops even on a busy stream', () async {
    final result = ble.scanOnce(
      services: ['180F'],
      timeout: const Duration(milliseconds: 40),
    );
    final d = DiscoveredDevice(
      id: 'D',
      name: 'device',
      serviceData: const {},
      manufacturerData: Uint8List(0),
      rssi: -44,
      serviceUuids: const [],
    );
    radio.scans
      ..add(d)
      ..add(d);
    expect(await result, [d]);
    expect(
      radio.filters!.single.toString(),
      '0000180f-0000-1000-8000-00805f9b34fb',
    );
    expect(radio.scans.hasListener, isFalse);
  });
  test('BLE shared link, binary reads, writes and notifications clean up on disconnect', () async {
    final joined = Future.wait([ble.connect('D'), ble.connect('D')]);
    expect(radio.connections, 1);
    radio.emit(DeviceConnectionState.connected);
    await joined;
    expect(ble.connectionState('D'), DeviceConnectionState.connected);
    final key = characteristic('D', '180f', '2a19');
    expect(bufferToHex(await ble.read(key)), '0cff');
    await ble.write(key, hexToBuffer('ff01'), withoutResponse: true);
    expect(radio.sent, [255, 1]);
    expect(await ble.notifications(key).first, [44]);
    expect(bufferToString(stringToBuffer('été')), 'été');
    final lost = ble.disconnections.first;
    radio.emit(DeviceConnectionState.disconnected);
    expect(await lost, 'D');
    expect(ble.connectionState('D'), DeviceConnectionState.disconnected);
    expect(radio.link.hasListener, isFalse);
  });
  test('BLE disconnect during handshake rejects pending connect and frees subscription', () async {
    final pending = expectLater(ble.connect('D'), throwsStateError);
    await ble.disconnect('D');
    await pending;
    expect(radio.link.hasListener, isFalse);
  });
}
