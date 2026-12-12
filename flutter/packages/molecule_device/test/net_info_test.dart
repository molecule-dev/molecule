import 'dart:async';
import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:molecule_device/molecule_device.dart';

void main() {
  test('NetInfo preserves metering, unknown connection and cellular generation independently', () {
    for (final type in ConnectionType.values) {
      final status = NetInfoNetwork.decode({
        'type': type.name,
        'isConnected': null,
        'details': {'isConnectionExpensive': true, 'cellularGeneration': '5g'},
      });
      expect(status.type, type);
      expect(status.connected, isFalse);
      expect(status.isMetered, isTrue);
      expect(
        status.cellularGeneration,
        type == ConnectionType.cellular ? '5g' : null,
      );
    }
    expect(
      NetInfoNetwork.decode({'type': 'future'}).type,
      ConnectionType.unknown,
    );
    expect(
      NetInfoNetwork.decode({
        'type': 'cellular',
        'details': {'cellularGeneration': '6g'},
      }).cellularGeneration,
      'unknown',
    );
  });
  test('NetInfo shares concurrent reads, buffers events during fetch and unsubscribes on last cancel', () async {
    var attached = 0, detached = 0, reads = 0, online = 0, offline = 0;
    final updates = StreamController<NetInfoSnapshot>.broadcast(
      onListen: () => attached++,
      onCancel: () => detached++,
    );
    addTearDown(updates.close);
    final initial = Completer<NetInfoSnapshot>();
    final provider = NetInfoNetwork(
      fetch: () {
        reads++;
        return initial.future;
      },
      updates: updates.stream,
    );
    final changes = <NetworkChange>[];
    final one = provider.onChange(changes.add);
    final two = provider.onOnline(() => online++);
    final three = provider.onOffline(() => offline++);
    expect(attached, 1);
    expect(reads, 1);
    updates.add({'type': 'wifi', 'isConnected': true});
    await Future<void>.delayed(Duration.zero);
    expect(changes, isEmpty);
    initial.complete({'type': 'wifi', 'isConnected': false});
    updates.add({'type': 'cellular', 'isConnected': true});
    updates.add({'type': 'none', 'isConnected': false});
    await Future<void>.delayed(Duration.zero);
    expect(changes.map((e) => e.connectivityChanged), [true, false, true]);
    expect(changes.map((e) => e.connectionTypeChanged), [false, true, true]);
    expect(online, 1);
    expect(offline, 1);
    await one.cancel();
    await two.cancel();
    expect(detached, 0);
    await three.cancel();
    expect(detached, 1);
    await provider.getStatus();
    expect(reads, 2);
  });
  test(
    'NetInfo probes with HEAD, rejects server errors and times out',
    () async {
      final server = await HttpServer.bind(InternetAddress.loopbackIPv4, 0);
      addTearDown(() => server.close(force: true));
      final methods = <String>[];
      server.listen((request) {
        methods.add(request.method);
        if (request.uri.path == '/slow') return;
        request.response.statusCode = request.uri.path == '/ok' ? 204 : 503;
        unawaited(request.response.close());
      });
      final uri = Uri.parse('http://127.0.0.1:${server.port}/ok');
      final provider = NetInfoNetwork(
        fetch: () async => {},
        updates: const Stream.empty(),
        probe: uri,
        timeout: const Duration(seconds: 1),
      );
      expect(await provider.checkConnectivity(), isTrue);
      expect(await provider.checkConnectivity(uri.resolve('/err')), isFalse);
      expect(await provider.checkConnectivity(uri.resolve('/slow')), isFalse);
      expect(methods, ['HEAD', 'HEAD', 'HEAD']);
    },
  );
}
