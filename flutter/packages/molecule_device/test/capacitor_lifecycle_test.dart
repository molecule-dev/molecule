import 'package:flutter_test/flutter_test.dart';
import 'package:molecule_device/molecule_device.dart';

import 'capacitor_events_test.dart' show Events;

void main() {
  test('Capacitor lifecycle deduplicates state changes, reports cellular cost and releases listeners', () async {
    final app = Events()..handler = (_, _) => {'url': 'demo://home'};
    final network = Events()
      ..handler = (_, _) => {'connected': true, 'connectionType': 'CELLULAR'};
    final lc = await CapacitorLifecycle.open(
      app: app,
      network: network,
      online: () => false,
      hidden: true,
      clock: () => DateTime.fromMillisecondsSinceEpoch(77),
    );
    expect(lc.getAppState(), AppState.background);
    expect((await lc.getLaunchInfo())?.url, Uri.parse('demo://home'));
    expect(await lc.getNetworkState(), (
      connected: true,
      connectionType: ConnectionType.cellular,
      isExpensive: true,
    ));
    final states = <StateChange>[], urls = <Uri>[], networks = <NetworkState>[];
    final unsub = lc.onAppStateChange(states.add);
    lc.onUrlOpen(urls.add);
    lc.onNetworkChange(networks.add);
    final state = app.listeners['appStateChange']!;
    state({'isActive': true});
    state({'isActive': true});
    unsub();
    state({'isActive': false});
    expect(states, [
      (previous: AppState.background, current: AppState.active, timestamp: 77),
    ]);
    expect(lc.getAppState(), AppState.background);
    app.listeners['appUrlOpen']!({'url': 'demo://settings'});
    expect(urls, [Uri.parse('demo://settings')]);
    network.listeners['networkStatusChange']!({
      'connected': false,
      'connectionType': 'none',
    });
    expect(networks.single.connected, isFalse);
    expect(networks.single.connectionType, ConnectionType.none);
    await lc.close();
    expect(app.listeners, isEmpty);
    expect(network.listeners, isEmpty);
    state({'isActive': true});
    expect(lc.getAppState(), AppState.background);
  });
}
