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
}
