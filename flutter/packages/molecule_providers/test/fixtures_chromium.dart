import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:molecule_providers/e2e.dart';
import 'package:molecule_providers/e2e_fixtures.dart';

void main() {
  test('Shared fixtures install the synced runtime, enforce strict targets and recover after reload', () async {
    final server = await HttpServer.bind(InternetAddress.loopbackIPv4, 0);
    addTearDown(() => server.close(force: true));
    server.listen((req) async {
      req.response.headers.contentType = ContentType.html;
      req.response.write(
        '''<!doctype html><title>Fixture</title><label>Name<input></label><button onclick="document.querySelector('output').textContent=document.querySelector('input').value">Save</button><button>Cancel</button><output data-testid="result"></output>''',
      );
      await req.response.close();
    });
    final url = Uri.parse('http://127.0.0.1:${server.port}/');
    final provider = PlaywrightProvider(bridge: File('tool/playwright.mjs'));
    await withBrowserPage(provider, (f) async {
      await f.page.navigate(E2ENavigation.goto, url: url);
      expect(await f.role('button').count(), 2);
      await expectLater(
        f.role('button').click(),
        throwsA(isA<E2EStrictModeError>()),
      );
      await f.label('Name').fill('Molecule');
      expect(await f.label('Name').inputValue(), 'Molecule');
      await f.role('button', label: 'Save').click();
      expect(await f.testId('result').textContent(), 'Molecule');
      await f.page.navigate(E2ENavigation.reload);
      expect(await f.role('button').last.textContent(), 'Cancel');
      await expectLater(
        f
            .locator('#absent')
            .waitFor('visible', timeout: const Duration(milliseconds: 150)),
        throwsA(isA<E2ETimeoutError>()),
      );
    });
  });
}
