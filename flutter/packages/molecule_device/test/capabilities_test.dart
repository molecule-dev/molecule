import 'dart:async';
import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:molecule_core/molecule_core.dart';
import 'package:molecule_device/molecule_device.dart';

class _Power implements PowerProvider {
  final source = StreamController<PowerStatus>.broadcast(sync: true);
  @override
  Future<PowerStatus> status() async => const PowerStatus(
    .5,
    'charging',
    lowPowerMode: true,
    chargingTime: Duration(minutes: 25),
  );
  @override
  Stream<PowerStatus> get changes => source.stream;
}

class _Connection extends PlatformDevice {
  final source = StreamController<Set<Transport>>.broadcast(sync: true);
  Set<Transport> current = {};
  void emit(Set<Transport> value) {
    current = value;
    source.add(value);
  }

  @override
  Future<Set<Transport>> network() async => current;
  @override
  Stream<Set<Transport>> get changes => source.stream;
}

class _Transient extends _Connection {
  int attempts = 0;
  @override
  Future<Set<Transport>> network() async {
    if (attempts++ == 0) throw const SocketException('transient failure');
    return {Transport.wifi};
  }
}

void main() {
  test('network polling retries a transient exception and retains the original deadline', () async {
    final source = _Transient();
    final network = NativeNetwork(source: source);
    expect(
      await network.waitForConnection(
        interval: Duration.zero,
        timeout: const Duration(seconds: 1),
      ),
      isTrue,
    );
    expect(source.attempts, 2);
    await source.source.close();
  });
  tearDown(reset);
  test('power monitoring retains early samples, reports threshold crossings and releases silent listeners', () async {
    final battery = _Power();
    bond(batteryBond, battery);
    final provider = getProvider(batteryBond);
    final events = <BatteryChange>[],
        charging = <bool>[],
        low = <double>[],
        critical = <double>[];
    final subscriptions = [
      provider.onChange(events.add),
      provider.onChargingChange(charging.add),
      provider.onLow(low.add),
      provider.onCritical(critical.add),
    ];
    for (final level in [.2, .19, .19, .14, .05, .04, .3, .1]) {
      battery.source.add(PowerStatus(level, 'discharging'));
    }
    await Future<void>.delayed(Duration.zero);
    expect(events, hasLength(7));
    expect(events.first.previous.level, .5);
    expect(events.last.levelChanged, isTrue);
    expect(charging, [false]);
    expect(low, [.19, .1]);
    expect(critical, [.04]);
    expect(await provider.canExecute(.5), isTrue);
    expect((await provider.status()).isAboveThreshold(.5), isFalse);
    expect(await provider.isCharging(), isTrue);
    expect(await provider.isLowPowerMode(), isTrue);
    final caps = await provider.getCapabilities();
    expect(caps.hasChargingTime, isTrue);
    expect(caps.hasDischargingTime, isFalse);
    expect(caps.hasLowPowerMode, isTrue);
    expect(formatRemainingTime(3700), '1h 1m');
    expect(formatRemainingTime(59), '0m');
    expect(formatRemainingTime(double.infinity), 'Unknown');
    for (final sub in subscriptions) {
      await sub.cancel();
    }
    expect(battery.source.hasListener, isFalse);
    await battery.source.close();
  });
  test('network transitions, online timeout and download policies respect metering and data saver', () async {
    final device = _Connection();
    bond(networkBond, NativeNetwork(source: device));
    final network = getProvider(networkBond);
    final log = <String>[], events = <NetworkChange>[];
    final subs = [
      network.onChange(events.add),
      network.onOnline(() => log.add('on')),
      network.onOffline(() => log.add('off')),
    ];
    device.emit({Transport.wifi});
    device.emit({Transport.mobile});
    device.emit({Transport.mobile});
    device.emit({});
    await Future<void>.delayed(Duration.zero);
    expect(log, ['on', 'off']);
    expect(events, hasLength(3));
    expect(events[1].previous.description, 'Wi-Fi');
    expect(events[1].connectivityChanged, isFalse);
    expect(events[1].connectionTypeChanged, isTrue);
    expect(events[1].current.suitableForLargeDownload, isFalse);
    expect(
      const NetworkStatus(
        ConnectionType.wifi,
        saveData: true,
      ).suitableForLargeDownload,
      isFalse,
    );
    expect(
      const NetworkStatus(
        ConnectionType.wifi,
        isMetered: true,
      ).suitableForLargeDownload,
      isFalse,
    );
    expect(await network.checkConnectivity(), isFalse);
    await expectLater(
      network.whenOnline(() => 1, timeout: Duration.zero),
      throwsA(isA<TimeoutException>()),
    );
    device.emit({Transport.wifi, Transport.ethernet});
    expect(await network.getConnectionType(), ConnectionType.ethernet);
    expect(await network.whenOnline(() => 23), 23);
    expect((await network.getCapabilities()).canDetectConnectionType, isTrue);
    for (final sub in subs) {
      await sub.cancel();
    }
    expect(device.source.hasListener, isFalse);
    await device.source.close();
  });
  test('network queue drains once on reconnection, propagates failure and rejects outstanding work on close', () async {
    final device = _Connection();
    final network = NativeNetwork(source: device);
    final events = <String>[];
    final queue = NetworkQueue(
      network,
      queueOffline: true,
      onOffline: () => events.add('offline'),
      onReconnect: () => events.add('online'),
    );
    final a = queue.run(() {
      events.add('first');
      return 2;
    });
    final b = expectLater(
      queue.run<int>(() => throw StateError('failed')),
      throwsStateError,
    );
    await Future<void>.delayed(Duration.zero);
    expect(events, ['offline']);
    device.emit({Transport.wifi});
    device.emit({Transport.mobile});
    expect(await a, 2);
    await b;
    expect(events, ['offline', 'online', 'first']);
    device.emit({});
    final pending = expectLater(queue.run(() => 1), throwsStateError);
    await Future<void>.delayed(Duration.zero);
    await queue.close();
    await pending;
    expect(device.source.hasListener, isFalse);
    final strict = NetworkQueue(network);
    await expectLater(strict.run(() => 1), throwsStateError);
    await strict.close();
    await device.source.close();
  });
  test(
    'network probe uses a live HEAD request and rejects server failures',
    () async {
      final server = await HttpServer.bind(InternetAddress.loopbackIPv4, 0);
      addTearDown(() => server.close(force: true));
      final methods = <String>[];
      server.listen((request) {
        methods.add(request.method);
        request.response.statusCode = request.uri.path == '/ok' ? 204 : 503;
        request.response.close();
      });
      final device = _Connection()..emit({Transport.wifi});
      final base = Uri.parse('http://127.0.0.1:${server.port}/ok');
      final network = NativeNetwork(source: device, probe: base);
      expect(await network.checkConnectivity(), isTrue);
      expect(await network.checkConnectivity(base.resolve('/fail')), isFalse);
      expect(methods, ['HEAD', 'HEAD']);
      await device.source.close();
    },
  );
}
