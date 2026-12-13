import 'dart:async';

import 'package:flutter_test/flutter_test.dart';
import 'package:molecule_providers/src/capacitor_push.dart';
import 'package:molecule_providers/src/push.dart';

typedef Data = Map<String, Object?>;

class Host {
  final events = <String, void Function(Data)>{};
  final calls = <String>[];
  final payloads = <Data?>[];
  FutureOr<Data> Function(String)? handle;
  Future<Future<void> Function()> listen(
    String name,
    void Function(Data) callback,
  ) async {
    events[name] = callback;
    return () async {
      events.remove(name);
    };
  }

  Future<Data> call(String method, [Data? payload]) async {
    calls.add(method);
    payloads.add(payload);
    return await handle?.call(method) ?? {};
  }

  CapacitorPush provider() => CapacitorPush(
    platform: PushPlatform.android,
    call: call,
    listen: listen,
    local: call,
    channelId: 'updates',
    channelName: 'Updates',
  );
}

void main() {
  test('Capacitor push configures one channel, shares registration, releases errors and unregisters', () async {
    final host = Host();
    final push = host.provider();
    host.handle = (method) {
      if (method == 'checkPermissions')
        return {'receive': 'prompt-with-rationale'};
      if (method == 'requestPermissions') return {'receive': 'granted'};
      if (method == 'register')
        host.events['registration']!({'value': 'first'});
      return {};
    };
    expect(await push.checkPermission(), PushPermission.prompt);
    expect(await push.requestPermission(), PushPermission.granted);
    final registration = push.register();
    expect(push.register(), same(registration));
    final token = await registration;
    expect(token.patch['pushPlatform'], 'fcm');
    expect(token.value, 'first');
    expect(token.timestamp, greaterThan(0));
    expect(host.payloads[2], {
      'id': 'updates',
      'name': 'Updates',
      'importance': 4,
    });
    expect(host.events, isEmpty);
    expect(await push.getToken(), same(token));
    await push.unregister();
    expect(await push.getToken(), isNull);
    host.handle = (method) {
      if (method == 'register')
        host.events['registrationError']!({'error': 'denied'});
      return {};
    };
    await expectLater(
      push.register(),
      throwsA(isA<StateError>().having((e) => e.message, 'message', 'denied')),
    );
    expect(host.calls.where((name) => name == 'createChannel').length, 1);
    expect(host.events, isEmpty);
    await push.destroy();
  });
  test('Capacitor push times out during asynchronous listener setup and removes late handles', () async {
    final host = Host();
    final ready = Completer<Future<void> Function()>();
    final removed = Completer<void>();
    final push = CapacitorPush(
      platform: PushPlatform.ios,
      call: host.call,
      listen: (_, _) => ready.future,
      timeout: const Duration(milliseconds: 10),
    );
    await expectLater(push.register(), throwsA(isA<TimeoutException>()));
    ready.complete(() async => removed.complete());
    await removed.future.timeout(const Duration(seconds: 2));
    expect(host.calls, isEmpty);
    expect(await push.getToken(), isNull);
    await push.destroy();
  });
  test('Capacitor push emits normalized actions, foreground deliveries and refreshed tokens, then detaches', () async {
    final host = Host();
    final push = host.provider();
    final events = <String>[];
    final off = await push.onNotificationReceived(
      (note, foreground) => events.add('${note.tag} $foreground'),
    );
    await push.onNotificationAction(
      (note, action) => events.add('${note.id} $action'),
    );
    await push.onTokenChange((token) => events.add(token.value));
    host.events['pushNotificationReceived']!({'id': 'x', 'group': 'mail'});
    host.events['pushNotificationActionPerformed']!({
      'notification': {'id': 'x'},
      'actionId': 'archive',
    });
    host.events['registration']!({'value': 'new'});
    expect(events, ['mail true', 'x archive', 'new']);
    expect((await push.getToken())?.value, 'new');
    await off();
    await off();
    expect(host.events.length, 2);
    await push.destroy();
    expect(host.events, isEmpty);
  });
  test('Capacitor push schedules stable numeric IDs, cancels pending, filters delivered and clamps badges', () async {
    final host = Host();
    final push = host.provider();
    expect(numericNotificationId('order-25'), 554979721);
    expect(numericNotificationId('002'), 2);
    final at = DateTime.utc(2027, 3, 1);
    final id = await push.scheduleLocal(
      title: 'Order',
      id: 'order-25',
      at: at,
      repeat: 'day',
      extra: {'id': 25},
    );
    expect(id, '554979721');
    expect(host.payloads.last, {
      'notifications': [
        {
          'id': 554979721,
          'title': 'Order',
          'body': '',
          'channelId': 'updates',
          'extra': {'id': 25},
          'schedule': {'at': at.toIso8601String(), 'every': 'day'},
        },
      ],
    });
    await push.cancelLocal('order-25');
    expect(host.payloads.last, {
      'notifications': [
        {'id': 554979721},
      ],
    });
    host.handle = (method) => {
      'notifications': [
        {'id': 1, 'title': 'One'},
        {'id': 2, 'title': 'Two'},
      ],
    };
    await push.cancelAllLocal();
    expect(host.payloads.last, {
      'notifications': [
        {'id': 1},
        {'id': 2},
      ],
    });
    await push.removeDelivered(['2']);
    expect(host.payloads.last, {
      'notifications': [
        {'id': 2, 'title': 'Two'},
      ],
    });
    await push.removeAllDelivered();
    expect(host.calls.last, 'removeAllDeliveredNotifications');
    await push.setBadge(4);
    expect(await push.getBadge(), 4);
    await push.setBadge(-5);
    expect(await push.getBadge(), 0);
    await push.destroy();
  });
}
