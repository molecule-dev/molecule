import 'package:flutter/foundation.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:molecule_core/molecule_core.dart';
import 'package:molecule_device/molecule_device.dart';

class _FakeRnLifecycle implements ReactNativeLifecycleBridge {
  @override
  String currentAppState = 'active';
  String? initialUrl = 'myapp://launch/home';
  bool throwInitialUrl = false;

  final appListeners = <String, Set<void Function(Object? payload)>>{};
  final urlListeners = <void Function(String url)>{};

  @override
  VoidCallback addAppStateListener(
    String event,
    void Function(Object? payload) listener,
  ) {
    appListeners.putIfAbsent(event, () => {}).add(listener);
    return () => appListeners[event]?.remove(listener);
  }

  @override
  VoidCallback addLinkingListener(void Function(String url) listener) {
    urlListeners.add(listener);
    return () => urlListeners.remove(listener);
  }

  @override
  Future<String?> getInitialUrl() async {
    if (throwInitialUrl) throw StateError('linking unavailable');
    return initialUrl;
  }

  void emitApp(String event, [Object? payload]) {
    for (final fn in (appListeners[event] ?? {}).toList()) {
      fn(payload);
    }
  }

  void emitUrl(String url) {
    for (final fn in urlListeners.toList()) {
      fn(url);
    }
  }
}

void main() {
  tearDown(reset);

  test('ReactNativeLifecycle tracks AppState transitions, memory warnings, deep links, launch info, network probes, and destroys cleanly', () async {
    final bridge = _FakeRnLifecycle();
    var probeStatus = 204;
    var probeThrows = false;
    final client = MockClient((request) async {
      expect(request.method, 'HEAD');
      if (probeThrows) throw http.ClientException('offline');
      return http.Response('', probeStatus);
    });

    final now = DateTime.utc(2026, 1, 1, 12, 0, 0);
    final lifecycle = ReactNativeLifecycle(
      bridge,
      httpClient: client,
      clock: () => now,
    );
    bond(lifecycleBond, lifecycle);

    expect(lifecycle.getAppState(), AppState.active);
    expect(await lifecycle.getBatteryState(), isNull);

    final launch = await lifecycle.getLaunchInfo();
    expect(launch!.coldStart, isTrue);
    expect(launch.url, Uri.parse('myapp://launch/home'));

    bridge.throwInitialUrl = true;
    expect(await lifecycle.getLaunchInfo(), isNull);
    bridge.throwInitialUrl = false;

    // Network connectivity probes
    var net = await lifecycle.getNetworkState();
    expect(net.connected, isTrue);
    expect(net.connectionType, ConnectionType.unknown);

    probeStatus = 503;
    expect((await lifecycle.getNetworkState()).connected, isFalse);

    probeThrows = true;
    expect((await lifecycle.getNetworkState()).connected, isFalse);

    // AppState, memory warning, and URL listeners
    final states = <StateChange>[];
    var warnings = 0;
    final urls = <Uri>[];
    final stopState = lifecycle.onAppStateChange(states.add);
    final stopMem = lifecycle.onMemoryWarning(() => warnings++);
    final stopUrl = lifecycle.onUrlOpen(urls.add);
    final stopNet = lifecycle.onNetworkChange((_) {});
    final stopBat = lifecycle.onBatteryChange((_) {});
    final stopTerm = lifecycle.onTerminate(() {});

    bridge.emitApp('change', 'inactive');
    bridge.emitApp('change', 'background');
    bridge.emitApp('change', 'other');
    bridge.emitApp('memoryWarning');
    bridge.emitUrl('myapp://item/42');

    expect(states.map((s) => (s.previous, s.current)), [
      (AppState.active, AppState.inactive),
      (AppState.inactive, AppState.background),
      (AppState.background, AppState.unknown),
    ]);
    expect(states.first.timestamp, now.millisecondsSinceEpoch);
    expect(warnings, 1);
    expect(urls, [Uri.parse('myapp://item/42')]);

    stopState();
    stopMem();
    stopUrl();
    stopNet();
    stopBat();
    stopTerm();

    lifecycle.destroy();
    expect(bridge.appListeners['change'], isEmpty);
    expect(bridge.appListeners['memoryWarning'], isEmpty);
    expect(bridge.urlListeners, isEmpty);
    expect(() => lifecycle.onTerminate(() {}), throwsStateError);
  });

  test('ReactNativeLifecycle respects trackUrlOpen: false and trackMemoryWarnings: false config flags', () {
    final bridge = _FakeRnLifecycle()..currentAppState = 'background';
    final lifecycle = ReactNativeLifecycle(
      bridge,
      config: ReactNativeLifecycleConfig(
        trackUrlOpen: false,
        trackMemoryWarnings: false,
      ),
    );
    addTearDown(lifecycle.destroy);

    expect(lifecycle.getAppState(), AppState.background);
    expect(bridge.appListeners['memoryWarning'], isNull);
    expect(bridge.urlListeners, isEmpty);
  });
}
