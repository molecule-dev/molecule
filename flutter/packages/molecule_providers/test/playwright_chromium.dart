import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:molecule_providers/e2e.dart';

void main() {
  test('Dart Playwright session drives Chromium navigation, form input, events and teardown', () async {
    final server = await HttpServer.bind(InternetAddress.loopbackIPv4, 0);
    addTearDown(() => server.close(force: true));
    server.listen((req) async {
      req.response.headers.contentType = ContentType.html;
      req.response.write(
        '<!doctype html><title>Local test</title><input id="name"><button onclick="console.log(document.getElementById(\'name\').value)">Save</button><a href="/detail">Details</a>',
      );
      await req.response.close();
    });
    final base = Uri.parse('http://127.0.0.1:${server.port}/');
    final provider = PlaywrightProvider(
      bridge: File('tool/playwright.mjs'),
      browser: E2EBrowser.chromium,
    );
    expect(
      await provider.install(flags: const ['--dry-run']),
      allOf(
        contains('Chrome for Testing'),
        contains('playwright chromium v'),
        contains('playwright chromium-headless-shell v'),
      ),
    );
    final page = await provider.connect(
      E2EConnectOptions(
        baseURL: base,
        viewport: (width: 720, height: 540),
        timeout: const Duration(seconds: 5),
      ),
    );
    addTearDown(page.close);
    final events = <E2EEvent>[];
    final ended = page.events.forEach(events.add);
    await page.navigate(E2ENavigation.goto, url: Uri.parse('/'));
    expect(page.url, base);
    expect(await page.evaluate('innerWidth'), 720);
    expect(await page.viewport(920, 680), (width: 920, height: 680));
    expect(await page.evaluate('n => n + innerWidth', arg: 5), 925);
    await page.fill('#name', 'hello');
    await page.click('button');
    await page.navigate(E2ENavigation.goto, url: Uri.parse('/detail'));
    expect(page.url.path, '/detail');
    await page.navigate(E2ENavigation.reload);
    await page.navigate(E2ENavigation.back);
    expect(page.url.path, '/');
    await page.navigate(E2ENavigation.forward);
    expect(page.url.path, '/detail');
    await expectLater(
      page.evaluate(
        'new Promise(() => {})',
        timeout: const Duration(milliseconds: 50),
      ),
      throwsA(isA<E2ETimeoutError>()),
    );
    await page.close();
    await page.close();
    await ended;
    expect(
      events.where((e) => e.name == 'console').map((e) => e.payload['text']),
      contains('hello'),
    );
    expect(
      events.where(
        (e) => e.name == 'pageerror' || e.payload['type'] == 'error',
      ),
      isEmpty,
    );
    expect(events.last.name, 'close');
  });
}
