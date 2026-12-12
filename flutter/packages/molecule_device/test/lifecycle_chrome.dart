import 'package:flutter_test/flutter_test.dart';
import 'package:molecule_device/web_lifecycle.dart';
import 'package:web/web.dart' as web;

void main() {
  test('Browser lifecycle reads launch URL and online status, releases pagehide events on close', () async {
    final lifecycle = await browserLifecycle();
    expect(
      (await lifecycle.getLaunchInfo())?.url,
      Uri.parse(web.window.location.href),
    );
    expect(
      (await lifecycle.getNetworkState()).connected,
      web.window.navigator.onLine,
    );
    final status = await lifecycle.getBatteryState();
    if (status != null) expect(status.level, inInclusiveRange(0, 1));
    var count = 0;
    lifecycle.onTerminate(() => count++);
    web.window.dispatchEvent(web.Event('pagehide'));
    expect(count, 1);
    await lifecycle.close();
    web.window.dispatchEvent(web.Event('pagehide'));
    expect(count, 1);
  });
}
