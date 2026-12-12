import 'package:flutter_test/flutter_test.dart';
import 'package:molecule_providers/src/push.dart';
import 'package:molecule_providers/src/react_native_push.dart';

class _FailingChannelBridge extends InMemoryExpoNotificationsBridge {
  @override
  Future<void> setNotificationChannelAsync(
    AndroidNotificationChannelConfig channel,
  ) async {
    throw StateError('channel api unavailable');
  }
}

void main() {
  test('ReactNativePush maps permissions, registers Expo token with projectId fallback and configures Android channel idempotently', () async {
    final bridge = InMemoryExpoNotificationsBridge(
      permissionStatus: 'undetermined',
      nextPermissionStatus: 'granted',
      initialExpoToken: 'ExponentPushToken[abc123]',
    );
    final push = createReactNativePushProvider(
      bridge: bridge,
      config: const ReactNativePushConfig(
        platform: PushPlatform.android,
        androidChannelId: 'alerts',
        androidChannelName: 'Alerts',
        androidChannelDescription: 'Important alerts',
        androidChannelImportance: AndroidChannelImportance.high,
        easProjectIdFallback: 'eas-proj-42',
      ),
    );
    addTearDown(push.destroy);

    expect(push.platform, PushPlatform.android);
    expect(await push.checkPermission(), PushPermission.defaultStatus);
    expect(await push.requestPermission(), PushPermission.granted);
    expect(await push.getToken(), isNull);

    final token = await push.register();
    expect(token.platform, PushPlatform.android);
    expect(token.value, 'ExponentPushToken[abc123]');
    expect(await push.getToken(), same(token));
    expect(bridge.requestedProjectIds, ['eas-proj-42']);
    expect(bridge.channels, hasLength(1));
    expect(bridge.channels.single.id, 'alerts');
    expect(bridge.channels.single.name, 'Alerts');
    expect(bridge.channels.single.importance, AndroidChannelImportance.high);

    // Re-registering does not recreate the already-ensured Android channel.
    await push.register();
    expect(bridge.channels, hasLength(1));

    // Explicit projectId takes precedence over easProjectIdFallback and iOS skips channels.
    final iosBridge = InMemoryExpoNotificationsBridge(
      permissionStatus: 'denied',
      initialExpoToken: 'ExponentPushToken[ios99]',
    );
    final iosPush = ReactNativePush(
      bridge: iosBridge,
      config: const ReactNativePushConfig(
        platform: PushPlatform.ios,
        androidChannelId: 'ignored-on-ios',
        projectId: 'explicit-project',
        easProjectIdFallback: 'fallback-project',
      ),
    );
    addTearDown(iosPush.destroy);
    expect(await iosPush.checkPermission(), PushPermission.denied);
    await iosPush.register();
    expect(iosBridge.requestedProjectIds, ['explicit-project']);
    expect(iosBridge.channels, isEmpty);

    // Android channel creation failure is reported via onError without breaking registration.
    final channelErrors = <Object>[];
    final resilient = ReactNativePush(
      bridge: _FailingChannelBridge(),
      config: const ReactNativePushConfig(
        platform: PushPlatform.android,
        androidChannelId: 'alerts',
      ),
      onError: (err, _) => channelErrors.add(err),
    );
    addTearDown(resilient.destroy);
    final recovered = await resilient.register();
    expect(recovered.value, 'ExponentPushToken[test-token]');
    expect(channelErrors, hasLength(1));
  });

  test('ReactNativePush handles foreground options, notification received/action listeners, token rotation and destroy cleanup', () async {
    final bridge = InMemoryExpoNotificationsBridge(
      initialExpoToken: 'ExponentPushToken[v1]',
    );
    const presentation = ForegroundPresentationOptions(
      shouldShowAlert: true,
      shouldPlaySound: false,
      shouldSetBadge: true,
    );
    final push = ReactNativePush(
      bridge: bridge,
      config: const ReactNativePushConfig(
        platform: PushPlatform.android,
        handleForeground: true,
        foregroundPresentation: presentation,
      ),
    );

    final received = <NotificationReceivedEvent>[];
    final actions = <NotificationActionEvent>[];
    final tokens = <PushToken>[];

    final offReceived = push.onNotificationReceived(received.add);
    final offAction = push.onNotificationAction(actions.add);
    final offToken = push.onTokenChange(tokens.add);

    expect(bridge.foregroundOptions, same(presentation));
    expect(bridge.activeListenerCount, 3);

    const note = PushNotification(
      id: 'msg-1',
      title: 'New Message',
      body: 'Ping',
      data: {'chatId': 'c-1'},
    );
    bridge.emitReceived(note);
    bridge.emitAction(note, 'reply');
    expect(received.single.notification.id, 'msg-1');
    expect(received.single.foreground, isTrue);
    expect(actions.single.actionId, 'reply');

    // Native device token rotation stores currentDeviceToken separately and emits fresh Expo token.
    bridge.expoToken = 'ExponentPushToken[v2]';
    bridge.emitNativeTokenChange('fcm-raw-device-token');
    await Future<void>.delayed(Duration.zero);
    expect(push.currentDeviceToken, 'fcm-raw-device-token');
    expect(tokens.single.value, 'ExponentPushToken[v2]');
    expect((await push.getToken())?.value, 'ExponentPushToken[v2]');

    // Individual unsubscribe removes only that listener.
    offReceived();
    expect(bridge.activeListenerCount, 2);

    // Unregister deregisters on OS and clears cached tokens.
    await push.unregister();
    expect(bridge.unregisterCalls, 1);
    expect(await push.getToken(), isNull);
    expect(push.currentDeviceToken, isNull);

    // destroy removes all remaining listeners cleanly.
    push.destroy();
    expect(bridge.activeListenerCount, 0);
    offAction();
    offToken();
    expect(() => push.register(), throwsStateError);
  });

  test('ReactNativePush manages local notification scheduling, delivered notifications and badge counts', () async {
    final bridge = InMemoryExpoNotificationsBridge();
    final push = ReactNativePush(
      bridge: bridge,
      config: const ReactNativePushConfig(
        platform: PushPlatform.android,
        androidChannelId: 'reminders',
      ),
    );
    addTearDown(push.destroy);

    final at = DateTime.utc(2026, 12, 25, 9, 0);
    final id1 = await push.scheduleLocal(
      LocalNotificationOptions(
        id: 'rem-1',
        title: 'Standup',
        body: 'Starts in 5m',
        at: at,
        extra: const {'room': 'main'},
        sound: 'chime.wav',
        badge: 2,
      ),
    );
    final id2 = await push.scheduleLocal(
      const LocalNotificationOptions(
        title: 'Lunch',
        channelId: 'custom-channel',
      ),
    );
    expect(id1, 'rem-1');
    expect(bridge.channels.single.id, 'reminders');

    final pending = await push.getPendingLocal();
    expect(pending, hasLength(2));
    expect(pending.first.channelId, 'reminders');
    expect(pending.last.channelId, 'custom-channel');

    await push.cancelLocal(id1);
    expect((await push.getPendingLocal()).map((n) => n.id), [id2]);
    await push.cancelAllLocal();
    expect(await push.getPendingLocal(), isEmpty);

    // Delivered notifications management.
    bridge.emitReceived(const PushNotification(id: 'd1', title: 'One'));
    bridge.emitReceived(const PushNotification(id: 'd2', title: 'Two'));
    expect((await push.getDelivered()).map((n) => n.id), ['d1', 'd2']);
    await push.removeDelivered(['d1']);
    expect((await push.getDelivered()).map((n) => n.id), ['d2']);
    await push.removeAllDelivered();
    expect(await push.getDelivered(), isEmpty);

    // Badge count management (clamps negatives to 0).
    await push.setBadge(5);
    expect(await push.getBadge(), 5);
    await push.setBadge(-3);
    expect(await push.getBadge(), 0);
    await push.setBadge(4);
    await push.clearBadge();
    expect(await push.getBadge(), 0);
  });
}
