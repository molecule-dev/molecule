import 'dart:convert';
import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:molecule_providers/e2e.dart';
import 'package:molecule_providers/e2e_fixtures.dart';
import 'package:molecule_providers/e2e_preview.dart';

void main() {
  test('Preview driver controls the upstream TypeScript hub and Chromium client across navigation', () async {
    final server = await Process.start('node', ['test/preview_hub.mjs']);
    server.stderr.listen(stderr.add);
    addTearDown(() async {
      await server.stdin.close();
      await server.exitCode.timeout(
        const Duration(seconds: 5),
        onTimeout: () {
          server.kill();
          return -1;
        },
      );
    });
    final ready = jsonDecode(
      await server.stdout
          .transform(utf8.decoder)
          .transform(const LineSplitter())
          .first,
    ) as Map;
    final port = ready['port'] as int;
    final browser = await PlaywrightProvider(
      bridge: File('tool/playwright.mjs'),
    ).connect();
    addTearDown(browser.close);
    final base = Uri.parse('http://127.0.0.1:$port/');
    await browser.navigate(E2ENavigation.goto, url: base);
    final provider = PreviewProvider(
      port: port,
      token: ready['token'] as String,
    );
    final page = await provider.connect(E2EConnectOptions(baseURL: base));
    addTearDown(page.close);
    expect((await page.listPages()).single['title'], 'Fixture');
    expect(await page.viewport(1280, 720), (width: 1280, height: 720));
    expect(await page.evaluate('n => n+2', arg: 3), 5);
    final log = page.events.firstWhere(
      (e) => e.name == 'console' && e.payload['text'] == 'preview ready',
    );
    await page.evaluate('() => console.log("preview ready")');
    expect(
      (await log.timeout(const Duration(seconds: 3))).payload['type'],
      'log',
    );
    await page.navigate(E2ENavigation.goto, url: Uri.parse('/second'));
    expect(page.url.path, '/second');
    expect(await E2EFixture(page).role('button').textContent(), 'Ready');
    await page.navigate(E2ENavigation.reload);
    expect(await page.evaluate('() => document.title'), 'Fixture');
    await page.close();
    expect(await browser.evaluate('document.title'), 'Fixture');
  });
}
