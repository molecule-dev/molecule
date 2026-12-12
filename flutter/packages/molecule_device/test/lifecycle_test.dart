import 'dart:async';

import 'package:flutter/widgets.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:molecule_core/molecule_core.dart';
import 'package:molecule_device/molecule_device.dart';

class Network extends PlatformDevice {
  final events = StreamController<Set<Transport>>.broadcast(sync: true);
  @override
  Stream<Set<Transport>> get changes => events.stream;
  @override
  Future<Set<Transport>> network() async => {Transport.wifi};
}

class Power implements PowerProvider {
  final events = StreamController<PowerStatus>.broadcast(sync: true);
  @override
  Stream<PowerStatus> get changes => events.stream;
  @override
  Future<PowerStatus> status() async => const PowerStatus(.5, 'charging');
}

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();
  tearDown(reset);
  testWidgets(
    'mobile lifecycle honors tracking flags and times out an unreachable probe',
    (tester) async {
      final network = Network();
      addTearDown(network.events.close);
      final pending = Completer<bool>();
      var calls = 0;
      final observer = FlutterLifecycle(
        network: network,
        trackMemoryWarnings: false,
        trackUrlOpen: false,
        connectivityCheck: () async {
          if (++calls == 1) return true;
          if (calls == 2) throw TimeoutException('offline');
          return pending.future;
        },
        connectivityCheckTimeout: const Duration(milliseconds: 20),
      );
      addTearDown(observer.destroy);
      final events = <Object>[];
      observer.onUrlOpen(events.add);
      observer.onMemoryWarning(() => events.add('warning'));
      tester.binding.handleMemoryPressure();
      expect(
        await observer.didPushRouteInformation(
          RouteInformation(uri: Uri.parse('/profile')),
        ),
        isFalse,
      );
      expect(events, isEmpty);
      expect(await observer.getNetworkState(), (
        connected: true,
        connectionType: ConnectionType.unknown,
        isExpensive: null,
      ));
      expect((await observer.getNetworkState()).connected, isFalse);
      final slow = observer.getNetworkState();
      await tester.pump(const Duration(milliseconds: 20));
      expect((await slow).connected, isFalse);
      pending.complete(true);
    },
  );
  testWidgets(
    'lifecycle delivers transitions, launch route, memory and termination once per subscription',
    (tester) async {
      final network = Network();
      addTearDown(network.events.close);
      final uri = Uri.parse('https://example.org/account');
      final observer = FlutterLifecycle(
        network: network,
        clock: () => DateTime.fromMillisecondsSinceEpoch(123),
        launch: LaunchInfo(coldStart: true, url: uri),
      );
      addTearDown(observer.destroy);
      bond(lifecycleBond, observer);
      final app = getProvider(lifecycleBond);
      expect((await app.getLaunchInfo())?.url, uri);
      expect(await app.getBatteryState(), isNull);
      observer.didChangeAppLifecycleState(AppLifecycleState.resumed);
      final changes = <StateChange>[];
      final routes = <Uri>[];
      var memory = 0, ended = 0;
      app.onAppStateChange(changes.add);
      app.onUrlOpen(routes.add);
      app.onTerminate(() => ended++);
      final stop = app.onMemoryWarning(() => memory++);
      observer.didChangeAppLifecycleState(AppLifecycleState.inactive);
      observer.didChangeAppLifecycleState(AppLifecycleState.hidden);
      observer.didChangeAppLifecycleState(AppLifecycleState.paused);
      expect(changes, [
        (current: AppState.inactive, previous: AppState.active, timestamp: 123),
        (
          current: AppState.background,
          previous: AppState.inactive,
          timestamp: 123,
        ),
      ]);
      expect(app.getAppState(), AppState.background);
      expect(
        await observer.didPushRouteInformation(RouteInformation(uri: uri)),
        isFalse,
      );
      expect(routes, [uri]);
      tester.binding.handleMemoryPressure();
      stop();
      stop();
      tester.binding.handleMemoryPressure();
      expect(memory, 1);
      observer.didChangeAppLifecycleState(AppLifecycleState.detached);
      expect(ended, 1);
      app.destroy();
      observer.didChangeAppLifecycleState(AppLifecycleState.detached);
      expect(ended, 1);
      expect(() => app.onMemoryWarning(() {}), throwsStateError);
    },
  );
  test('network and battery streams deduplicate transports and release subscriptions', () async {
    final network = Network();
    final power = Power();
    addTearDown(network.events.close);
    addTearDown(power.events.close);
    bond(device, network);
    bond(batteryBond, power);
    final app = FlutterLifecycle();
    addTearDown(app.destroy);
    expect((await app.getNetworkState()).connectionType, ConnectionType.wifi);
    expect((await app.getBatteryState())?.isCharging, isTrue);
    final events = <NetworkState>[];
    final charges = <PowerStatus>[];
    final cancel = app.onNetworkChange(events.add);
    app.onBatteryChange(charges.add);
    network.events
      ..add({})
      ..add({Transport.mobile})
      ..add({Transport.mobile});
    power.events.add(const PowerStatus(.8, 'full'));
    expect(events.length, 2);
    expect(events.first.connected, isFalse);
    expect(events.last.isExpensive, isTrue);
    expect(charges.single.level, .8);
    cancel();
    expect(network.events.hasListener, isFalse);
    app.destroy();
    expect(power.events.hasListener, isFalse);
  });
}
