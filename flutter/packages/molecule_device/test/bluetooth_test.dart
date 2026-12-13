import 'dart:async';
import 'dart:typed_data';

import 'package:flutter_test/flutter_test.dart';
import 'package:flutter_reactive_ble/flutter_reactive_ble.dart';
import 'package:molecule_device/native_bluetooth.dart';

class _FakeService extends Fake implements Service {
  _FakeService(this.id);
  @override
  final Uuid id;
}

class _Radio extends Fake implements FlutterReactiveBle {
  final link = StreamController<ConnectionStateUpdate>.broadcast();
  final scans = StreamController<DiscoveredDevice>();
  final statusEvents = StreamController<BleStatus>.broadcast();
  BleStatus currentStatus = BleStatus.ready;
  List<Uuid>? filters;
  Duration? lastTimeout;
  int connections = 0;
  int discoverCalls = 0;
  List<Service> services = const [];
  bool failScan = false;
  List<int>? sent;
  List<int>? sentWithResponse;

  @override
  BleStatus get status => currentStatus;

  @override
  Stream<BleStatus> get statusStream => statusEvents.stream;

  @override
  Stream<DiscoveredDevice> scanForDevices({
    required List<Uuid> withServices,
    ScanMode scanMode = ScanMode.balanced,
    bool requireLocationServicesEnabled = true,
  }) {
    filters = withServices;
    return failScan ? Stream.error(StateError('scan failed')) : scans.stream;
  }

  @override
  Stream<ConnectionStateUpdate> connectToDevice({
    required String id,
    Map<Uuid, List<Uuid>>? servicesWithCharacteristicsToDiscover,
    Duration? connectionTimeout,
  }) {
    connections++;
    lastTimeout = connectionTimeout;
    return link.stream;
  }

  void emit(
    DeviceConnectionState state, {
    GenericFailure<ConnectionError>? failure,
  }) => link.add(
    ConnectionStateUpdate(
      deviceId: 'D',
      connectionState: state,
      failure: failure,
    ),
  );

  @override
  Future<void> discoverAllServices(String deviceId) async {
    discoverCalls++;
  }

  @override
  Future<List<Service>> getDiscoveredServices(String deviceId) async =>
      services;

  @override
  Future<void> writeCharacteristicWithoutResponse(
    QualifiedCharacteristic characteristic, {
    required List<int> value,
  }) async {
    sent = value;
  }

  @override
  Future<void> writeCharacteristicWithResponse(
    QualifiedCharacteristic characteristic, {
    required List<int> value,
  }) async {
    sentWithResponse = value;
  }

  @override
  Future<List<int>> readCharacteristic(
    QualifiedCharacteristic characteristic,
  ) async => [12, 255];

  @override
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
    unawaited(radio.statusEvents.close());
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

  test('BLE StandardServices, StandardCharacteristics, expandUuid, and dashless normalizeUuid match spec', () {
    expect(
      StandardServices.genericAccess,
      '00001800-0000-1000-8000-00805f9b34fb',
    );
    expect(
      StandardServices.genericAttribute,
      '00001801-0000-1000-8000-00805f9b34fb',
    );
    expect(
      StandardServices.deviceInformation,
      '0000180a-0000-1000-8000-00805f9b34fb',
    );
    expect(StandardServices.battery, '0000180f-0000-1000-8000-00805f9b34fb');
    expect(StandardServices.heartRate, '0000180d-0000-1000-8000-00805f9b34fb');
    expect(
      StandardServices.healthThermometer,
      '00001809-0000-1000-8000-00805f9b34fb',
    );
    expect(
      StandardServices.bloodPressure,
      '00001810-0000-1000-8000-00805f9b34fb',
    );

    expect(
      StandardCharacteristics.deviceName,
      '00002a00-0000-1000-8000-00805f9b34fb',
    );
    expect(
      StandardCharacteristics.appearance,
      '00002a01-0000-1000-8000-00805f9b34fb',
    );
    expect(
      StandardCharacteristics.batteryLevel,
      '00002a19-0000-1000-8000-00805f9b34fb',
    );
    expect(
      StandardCharacteristics.manufacturerName,
      '00002a29-0000-1000-8000-00805f9b34fb',
    );
    expect(
      StandardCharacteristics.modelNumber,
      '00002a24-0000-1000-8000-00805f9b34fb',
    );
    expect(
      StandardCharacteristics.serialNumber,
      '00002a25-0000-1000-8000-00805f9b34fb',
    );
    expect(
      StandardCharacteristics.firmwareRevision,
      '00002a26-0000-1000-8000-00805f9b34fb',
    );
    expect(
      StandardCharacteristics.heartRateMeasurement,
      '00002a37-0000-1000-8000-00805f9b34fb',
    );

    expect(expandUuid('180f'), StandardServices.battery);
    expect(expandUuid('12345678'), '12345678-0000-1000-8000-00805f9b34fb');
    expect(expandUuid(StandardServices.heartRate), StandardServices.heartRate);

    expect(
      normalizeUuid('0000180F00001000800000805F9B34FB'),
      StandardServices.battery,
    );
    expect(
      normalizeUuid('00002A37-0000-1000-8000-00805F9B34FB'),
      StandardCharacteristics.heartRateMeasurement,
    );
    expect(normalizeUuid('180D'), StandardServices.heartRate);
    expect(normalizeUuid('ABCDEF12'), 'abcdef12-0000-1000-8000-00805f9b34fb');
  });

  test('BLE state, capabilities, permissions, settings, requestEnable, and listeners work with hooks', () async {
    var permStatus = BluetoothPermissionStatus.prompt;
    var openedSettings = 0;
    var enableCalls = 0;
    final custom = NativeBluetooth(
      radio: radio,
      checkPermission: ({required request}) async {
        if (request) {
          permStatus = BluetoothPermissionStatus.granted;
        }
        return permStatus;
      },
      openSettingsHandler: () async {
        openedSettings++;
        return true;
      },
      enableHandler: () async {
        enableCalls++;
        radio.currentStatus = BleStatus.ready;
        return true;
      },
    );
    addTearDown(custom.dispose);

    // State & capabilities across radio statuses
    radio.currentStatus = BleStatus.ready;
    expect(await custom.getState(), BluetoothState.poweredOn);
    expect(await custom.isEnabled(), isTrue);
    expect(await custom.requestEnable(), isTrue);
    expect(enableCalls, 0);
    var caps = await custom.getCapabilities();
    expect(caps.supported, isTrue);
    expect(caps.state, BluetoothState.poweredOn);
    expect(caps.canScan, isTrue);
    expect(caps.canConnect, isTrue);
    expect(caps.canWrite, isTrue);
    expect(caps.canNotify, isTrue);

    radio.currentStatus = BleStatus.poweredOff;
    expect(await custom.getState(), BluetoothState.poweredOff);
    expect(await custom.isEnabled(), isFalse);
    caps = await custom.getCapabilities();
    expect(caps.supported, isTrue);
    expect(caps.canScan, isFalse);
    expect(await custom.requestEnable(), isTrue);
    expect(enableCalls, 1);

    radio.currentStatus = BleStatus.unsupported;
    caps = await custom.getCapabilities();
    expect(caps.supported, isFalse);
    expect(caps.state, BluetoothState.unsupported);

    radio.currentStatus = BleStatus.unauthorized;
    expect(await custom.getState(), BluetoothState.unauthorized);
    radio.currentStatus = BleStatus.locationServicesDisabled;
    expect(await custom.getState(), BluetoothState.unauthorized);
    radio.currentStatus = BleStatus.unknown;
    expect(await custom.getState(), BluetoothState.unknown);

    // Permissions & settings hooks
    expect(
      await custom.getPermissionStatus(),
      BluetoothPermissionStatus.prompt,
    );
    expect(await custom.permission(), isFalse);
    expect(await custom.requestPermission(), BluetoothPermissionStatus.granted);
    expect(await custom.permission(request: true), isTrue);
    expect(await custom.openSettings(), isTrue);
    expect(openedSettings, 1);

    // onStateChange & unsubscribe
    final states = <BluetoothState>[];
    final stopState = custom.onStateChange(states.add);
    radio.statusEvents.add(BleStatus.poweredOff);
    radio.statusEvents.add(BleStatus.ready);
    await Future<void>.delayed(Duration.zero);
    stopState();
    radio.statusEvents.add(BleStatus.unsupported);
    await Future<void>.delayed(Duration.zero);
    expect(states, [BluetoothState.poweredOff, BluetoothState.poweredOn]);

    // onDisconnect filtering by deviceId
    var disconnectedCount = 0;
    final stopDisc = custom.onDisconnect('D', () => disconnectedCount++);
    final connectFuture = custom.connect('D');
    radio.emit(DeviceConnectionState.connected);
    await connectFuture;
    radio.emit(DeviceConnectionState.disconnected);
    await Future<void>.delayed(Duration.zero);
    expect(disconnectedCount, 1);
    stopDisc();
  });

  test('BLE discoverServices, writeWithResponse, autoConnect, timeouts, and error paths', () async {
    final svc = _FakeService(Uuid.parse(StandardServices.battery));
    radio.services = [svc];
    expect(await ble.discoverServices('D'), [svc]);
    expect(radio.discoverCalls, 1);

    // Write with response (default withoutResponse: false)
    final key = characteristic(
      'D',
      StandardServices.battery,
      StandardCharacteristics.batteryLevel,
    );
    await ble.write(key, Uint8List.fromList([7, 8]));
    expect(radio.sentWithResponse, [7, 8]);

    // ConnectOptions.autoConnect passes null connectionTimeout
    final autoFuture = ble.connect(
      'D',
      options: const ConnectOptions(autoConnect: true),
    );
    expect(radio.lastTimeout, isNull);
    radio.emit(DeviceConnectionState.connected);
    await autoFuture;
    await ble.disconnect('D');

    // Connection timeout cleans up link & throws TimeoutException
    await expectLater(
      ble.connect('D', timeout: const Duration(milliseconds: 20)),
      throwsA(isA<TimeoutException>()),
    );
    expect(ble.connectionState('D'), DeviceConnectionState.disconnected);

    // Scan error propagation
    radio.failScan = true;
    await expectLater(
      ble.scan(services: [StandardServices.heartRate]).first,
      throwsStateError,
    );
    radio.failScan = false;

    // Connect after dispose throws StateError
    await ble.dispose();
    await expectLater(ble.connect('D'), throwsStateError);
  });
}
