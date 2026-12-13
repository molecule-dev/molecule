import 'package:flutter/foundation.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:molecule_core/molecule_core.dart';
import 'package:molecule_device/molecule_device.dart';

class _FakeNetInfo implements ReactNativeNetInfoBridge {
  NetInfoSnapshot current = const NetInfoSnapshot(
    type: 'wifi',
    isConnected: true,
    isConnectionExpensive: false,
  );
  int attachCount = 0;
  int detachCount = 0;
  final listeners = <void Function(NetInfoSnapshot state)>{};

  @override
  Future<NetInfoSnapshot> fetch() async => current;

  @override
  VoidCallback addEventListener(void Function(NetInfoSnapshot state) listener) {
    attachCount++;
    listeners.add(listener);
    return () {
      if (listeners.remove(listener)) detachCount++;
    };
  }

  void emit(NetInfoSnapshot snapshot) {
    current = snapshot;
    for (final fn in listeners.toList()) {
      fn(snapshot);
    }
  }
}

void main() {
  tearDown(reset);

  test('ReactNativeNetwork maps all NetInfo types, cellular generations, metered flag, capabilities, and connectivity checks', () async {
    final bridge = _FakeNetInfo();
    Uri? lastProbed;
    var probeCode = 204;
    var probeThrows = false;
    final client = MockClient((req) async {
      lastProbed = req.url;
      if (probeThrows) throw http.ClientException('network down');
      return http.Response('', probeCode);
    });

    final net = ReactNativeNetwork(bridge, httpClient: client);
    addTearDown(net.dispose);
    bond(networkBond, net);

    final caps = await net.getCapabilities();
    expect(caps.supported, isTrue);
    expect(caps.canDetectConnectionType, isTrue);
    expect(caps.canDetectCellularGeneration, isTrue);
    expect(caps.canEstimateSpeed, isFalse);
    expect(caps.canDetectMetered, isTrue);

    for (final entry in {
      'wifi': ConnectionType.wifi,
      'cellular': ConnectionType.cellular,
      'ethernet': ConnectionType.ethernet,
      'bluetooth': ConnectionType.bluetooth,
      'vpn': ConnectionType.vpn,
      'other': ConnectionType.other,
      'none': ConnectionType.none,
      'weird': ConnectionType.unknown,
    }.entries) {
      bridge.current = NetInfoSnapshot(
        type: entry.key,
        isConnected: entry.key != 'none',
        cellularGeneration: '5g',
        isConnectionExpensive: entry.key == 'cellular',
      );
      final status = await net.getStatus();
      expect(status.type, entry.value);
      expect(status.connected, entry.key != 'none');
      expect(status.cellularGeneration, entry.key == 'cellular' ? '5g' : null);
      expect(status.isMetered, entry.key == 'cellular');
    }

    // Unknown cellular generation normalizes to 'unknown'; isConnected false overrides connected
    bridge.current = const NetInfoSnapshot(
      type: 'cellular',
      isConnected: false,
      cellularGeneration: '6g',
    );
    final offlineCell = await net.getStatus();
    expect(offlineCell.connected, isFalse);
    expect(offlineCell.cellularGeneration, 'unknown');

    // checkConnectivity HEAD probes
    expect(await net.checkConnectivity(), isTrue);
    expect(lastProbed.toString(), 'https://clients3.google.com/generate_204');
    final customUri = Uri.parse('https://health.molecule.dev/ping');
    probeCode = 200;
    expect(await net.checkConnectivity(customUri), isTrue);
    expect(lastProbed, customUri);
    probeCode = 500;
    expect(await net.checkConnectivity(), isFalse);
    probeThrows = true;
    expect(await net.checkConnectivity(), isFalse);
  });

  test('ReactNativeNetwork lazily attaches and detaches NetInfo listeners and emits online/offline transitions', () async {
    final bridge = _FakeNetInfo();
    final net = ReactNativeNetwork(bridge);
    addTearDown(net.dispose);

    expect(bridge.attachCount, 0);
    final received = <NetworkStatus>[];
    final sub = net.changes.listen(received.add);
    expect(bridge.attachCount, 1);

    bridge.emit(const NetInfoSnapshot(type: 'none', isConnected: false));
    bridge.emit(
      const NetInfoSnapshot(
        type: 'cellular',
        isConnected: true,
        cellularGeneration: '4g',
        isConnectionExpensive: true,
      ),
    );
    await Future<void>.delayed(Duration.zero);

    expect(received, hasLength(2));
    expect(received.first.connected, isFalse);
    expect(received.last.type, ConnectionType.cellular);
    expect(received.last.cellularGeneration, '4g');
    expect(received.last.isMetered, isTrue);

    await sub.cancel();
    expect(bridge.detachCount, 1);
    expect(bridge.listeners, isEmpty);

    // Works with ConnectivityActions.onOffline / onOnline
    var wentOffline = 0;
    var wentOnline = 0;
    final offSub = net.onOffline(() => wentOffline++);
    final onSub = net.onOnline(() => wentOnline++);
    await Future<void>.delayed(Duration.zero);
    bridge.emit(const NetInfoSnapshot(type: 'none', isConnected: false));
    bridge.emit(const NetInfoSnapshot(type: 'wifi', isConnected: true));
    await Future<void>.delayed(Duration.zero);
    expect(wentOffline, 1);
    expect(wentOnline, 1);
    await offSub.cancel();
    await onSub.cancel();
  });
}
