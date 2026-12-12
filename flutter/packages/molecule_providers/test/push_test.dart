import 'dart:convert';

import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:molecule_core/molecule_core.dart';
import 'package:molecule_http/molecule_http.dart';
import 'package:molecule_providers/molecule_providers.dart';

class Adapter implements PushProvider {
  Adapter(this.platform);
  @override
  final PushPlatform platform;
  PushPermission permission = PushPermission.granted;
  bool failed = false;
  bool revoked = false;
  String? key;
  PushToken? token;
  @override
  Future<PushPermission> checkPermission() async => permission;
  @override
  Future<PushPermission> requestPermission() => checkPermission();
  @override
  Future<PushToken?> getToken() async => token;
  @override
  Future<PushToken> register({String? vapidPublicKey}) async {
    key = vapidPublicKey;
    if (failed) throw StateError('failed');
    return token = PushToken(
      platform,
      platform == PushPlatform.web
          ? '{"endpoint":"https://example.org/device"}'
          : 'registration',
    );
  }

  @override
  Future<void> unregister() async {
    revoked = true;
    token = null;
    if (failed) throw StateError('unavailable');
  }
}

void main() {
  late DeviceSessions sessions;
  final requests = <http.Request>[];
  final responses = <Object>[];
  setUp(() {
    requests.clear();
    responses.clear();
    final client = HttpClient(
      baseUrl: Uri.parse('https://app.example/api/'),
      transport: MockClient((request) async {
        requests.add(request);
        return http.Response(
          jsonEncode(responses.removeAt(0)),
          200,
          headers: {'content-type': 'application/json'},
        );
      }),
    );
    addTearDown(client.close);
    sessions = DeviceSessions(client);
  });
  tearDown(reset);
  for (final platform in PushPlatform.values) {
    test(
      'push saves ${platform.name} subscription on the current session',
      () async {
        final adapter = Adapter(platform);
        bond(pushBond, adapter);
        responses.addAll([
          if (platform == PushPlatform.web) {'publicKey': 'key'},
          [
            {'id': 'other'},
            {'id': 'mine', 'isCurrent': true},
          ],
          {},
        ]);
        await sessions.setPush(true);
        expect(requests.map((r) => r.url.path), [
          if (platform == PushPlatform.web) '/api/devices/push/public-key',
          '/api/devices',
          '/api/devices/mine',
        ]);
        expect(adapter.key, platform == PushPlatform.web ? 'key' : null);
        expect(requests.last.method, 'PATCH');
        expect(jsonDecode(requests.last.body), {
          'hasPushSubscription': true,
          'pushSubscription': switch (platform) {
            PushPlatform.web => {'endpoint': 'https://example.org/device'},
            PushPlatform.android => {
              'registrationId': 'registration',
              'registrationType': 'FCM',
            },
            PushPlatform.ios => {'registrationId': 'registration'},
          },
          if (platform != PushPlatform.web)
            'pushPlatform': platform == PushPlatform.ios ? 'apn' : 'fcm',
        });
      },
    );
  }
  test('push disables remote subscription even after local failure and handles absent devices', () async {
    final adapter = Adapter(PushPlatform.ios)..failed = true;
    responses.addAll([
      [
        {'id': 'fallback', 'hasPushSubscription': true},
      ],
      [
        {'id': 'fallback'},
      ],
      {},
      [],
    ]);
    expect(await sessions.pushEnabled(), isTrue);
    await sessions.setPush(false, provider: adapter);
    expect(adapter.revoked, isTrue);
    expect(requests.last.url.path, '/api/devices/fallback');
    expect(jsonDecode(requests.last.body), {
      'pushSubscription': null,
      'hasPushSubscription': false,
    });
    await sessions.setPush(false, provider: adapter);
    expect(requests.last.method, 'GET');
  });
  test('push separates denied permission, unconfigured server, registration and persistence errors', () async {
    final adapter = Adapter(PushPlatform.web)
      ..permission = PushPermission.denied;
    Future<void> check(PushFailure reason) =>
        expectLater(sessions.setPush(true, provider: adapter), throwsA(reason));
    await check(PushFailure.permissionDenied);
    expect(requests, isEmpty);
    adapter.permission = PushPermission.granted;
    responses.addAll([
      {},
      {'publicKey': 'key'},
      {'publicKey': 'key'},
      [],
    ]);
    await check(PushFailure.serverUnconfigured);
    adapter.failed = true;
    await check(PushFailure.registerFailed);
    adapter.failed = false;
    await check(PushFailure.persistFailed);
    expect(requests.where((r) => r.method == 'PATCH'), isEmpty);
  });
  test(
    'sessions revoke only the encoded device and reject invalid identifiers',
    () async {
      responses.add({});
      await sessions.revoke('a/b');
      expect(requests.single.url.path, '/api/devices/a%2Fb');
      expect(requests.single.method, 'DELETE');
      await expectLater(sessions.revoke('..'), throwsArgumentError);
      expect(requests.length, 1);
    },
  );
  test('setPushProvider, getPushProvider, hasPushProvider, enablePushNotifications and disablePushNotifications return typed PushToggleResult', () async {
    expect(hasPushProvider(), isFalse);
    final webAdapter = Adapter(PushPlatform.web);
    setPushProvider(webAdapter);
    expect(hasPushProvider(), isTrue);
    expect(getPushProvider(), same(webAdapter));

    final client = HttpClient(
      baseUrl: Uri.parse('https://app.example/api/'),
      transport: MockClient((request) async {
        requests.add(request);
        return http.Response(
          jsonEncode(responses.removeAt(0)),
          200,
          headers: {'content-type': 'application/json'},
        );
      }),
    );
    addTearDown(client.close);

    // Permission denied returns PushToggleResult.failed(permissionDenied) without throwing.
    webAdapter.permission = PushPermission.denied;
    final denied = await enablePushNotifications(http: client);
    expect(denied.ok, isFalse);
    expect(denied.reason, PushFailure.permissionDenied);

    // Server unconfigured returns serverUnconfigured.
    webAdapter.permission = PushPermission.granted;
    responses.add({});
    final unconfigured = await enablePushNotifications(http: client);
    expect(unconfigured.ok, isFalse);
    expect(unconfigured.reason, PushFailure.serverUnconfigured);

    // Registration failure returns registerFailed with message.
    webAdapter.failed = true;
    responses.add({'publicKey': 'vapid-key'});
    final regFailed = await enablePushNotifications(http: client);
    expect(regFailed.ok, isFalse);
    expect(regFailed.reason, PushFailure.registerFailed);
    expect(regFailed.message, isNotEmpty);

    // Full enable succeeds and persists web subscription.
    webAdapter.failed = false;
    responses.addAll([
      {'publicKey': 'vapid-key'},
      [
        {'id': 'dev-1', 'isCurrent': true},
      ],
      {},
    ]);
    final enabled = await enablePushNotifications(http: client);
    expect(enabled.ok, isTrue);
    expect(enabled.reason, isNull);

    // Disable succeeds even when local unregister throws.
    webAdapter.failed = true;
    responses.addAll([
      [
        {'id': 'dev-1', 'isCurrent': true, 'hasPushSubscription': true},
      ],
      {},
    ]);
    final disabled = await disablePushNotifications(http: client);
    expect(disabled.ok, isTrue);

    // readCurrentDevicePushEnabled reads server truth and degrades safely.
    responses.add([
      {'id': 'dev-1', 'isCurrent': true, 'hasPushSubscription': true},
    ]);
    expect(await readCurrentDevicePushEnabled(client), isTrue);

    // Token platform & subscription helpers.
    const androidToken = PushToken(PushPlatform.android, 'fcm-tok');
    const iosToken = PushToken(PushPlatform.ios, 'apns-tok');
    expect(pushPlatformFromToken(androidToken), 'fcm');
    expect(pushPlatformFromToken(iosToken), 'apn');
    expect(subscriptionFromToken(androidToken), {
      'registrationId': 'fcm-tok',
      'registrationType': 'FCM',
    });
  });
}
