import 'package:flutter_test/flutter_test.dart';
import 'package:molecule_providers/molecule_providers.dart';
import 'package:molecule_providers/web_push.dart';

void main() {
  test('clean Chromium origin has no subscription or notifications and fails registration without a worker', () async {
    final push = WebPush();
    addTearDown(push.dispose);
    expect(push.platform, PushPlatform.web);
    expect(await push.checkPermission(), isIn(PushPermission.values));
    if (!push.supportsNotifications) {
      expect(await push.checkPermission(), PushPermission.denied);
      expect(await push.requestPermission(), PushPermission.denied);
    }
    expect(await push.getToken(), isNull);
    expect(await push.delivered(), isEmpty);
    await expectLater(push.register(), throwsStateError);
    final revoked = push.tokens.first;
    await push.unregister();
    expect(await revoked, isNull);
    expect(push.pending, isEmpty);
  });
  test('WebPush unified listeners, badge count, delivered API and destroy lifecycle work cleanly in Chromium', () async {
    final push = WebPush(vapidPublicKey: 'test-vapid');
    addTearDown(push.destroy);

    final received = <NotificationReceivedEvent>[];
    final actions = <NotificationActionEvent>[];
    final offReceived = push.onNotificationReceived(received.add);
    final offAction = push.onNotificationAction(actions.add);

    const sample = PushNotification(
      id: 'n-1',
      title: 'Hello',
      body: 'World',
      data: {'route': '/inbox'},
    );
    push.dispatchReceived(sample);
    push.dispatchAction(sample, actionId: 'open');
    expect(received.single.notification.id, 'n-1');
    expect(received.single.foreground, isTrue);
    expect(actions.single.actionId, 'open');

    offReceived();
    offAction();
    push.dispatchReceived(sample);
    expect(received, hasLength(1));

    expect(await push.getDelivered(), isEmpty);
    expect(await push.getPendingLocal(), isEmpty);
    await push.removeDelivered(['n-1']);
    await push.removeAllDelivered();
    await push.cancelLocal('missing');
    await push.cancelAllLocal();

    await push.setBadge(3);
    expect(await push.getBadge(), 3);
    await push.clearBadge();
    expect(await push.getBadge(), 0);
  });
}
