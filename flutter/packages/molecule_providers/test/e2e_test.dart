import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:molecule_core/molecule_core.dart'
    show setProvider, getProvider, unbond;
import 'package:molecule_providers/e2e.dart';

void main() {
  test('E2E runner resolves sandbox browser, workers, overrides and limits without starting servers', () {
    final root = Directory.systemTemp.createTempSync('runner');
    addTearDown(() => root.deleteSync(recursive: true));
    final env = {
      'HOME': root.path,
      'PLAYWRIGHT_BROWSERS_PATH': '0',
      'CI': 'true',
    };
    final runner = E2ERunner(
      app: root,
      sandbox: true,
      environment: env,
      processors: 1,
    );
    expect(runner.providerName, 'preview');
    expect(runner.workers, 1);
    expect(runner.fullyParallel, isFalse);
    expect(runner.retries, 0);
    expect(runner.maxFailures, 8);
    expect(runner.timeout, const Duration(seconds: 30));
    expect(runner.servers, isEmpty);
    Directory('${runner.browsers.path}/chromium-1248')
        .createSync(recursive: true);
    expect(runner.providerName, 'playwright');
    expect(runner.fullyParallel, isTrue);
    expect(
      E2ERunner(sandbox: true, environment: env, processors: 8).workers,
      2,
    );
    env['MOL_E2E_PROVIDER'] = ' custom ';
    expect(runner.providerName, 'custom');
  });
  test('E2E runner detects Flutter and npm development servers and respects externally managed URLs', () {
    final root = Directory.systemTemp.createTempSync('servers');
    addTearDown(() => root.deleteSync(recursive: true));
    final app = Directory('${root.path}/app')..createSync();
    final env = {'CI': '1', 'PORT': '4005', 'VITE_PORT': '5070'};
    final runner = E2ERunner(app: app, environment: env, sandbox: false);
    expect(runner.servers, isEmpty);
    File('${app.path}/package.json')
        .writeAsStringSync('{"scripts":{"dev":"vite"}}');
    Directory('${root.path}/api').createSync();
    File('${root.path}/api/package.json')
        .writeAsStringSync('{"scripts":{"dev":"start"}}');
    expect(runner.servers.map((s) => s.url.toString()), [
      'http://localhost:4005/health',
      'http://localhost:5070',
    ]);
    expect(runner.workers, '50%');
    expect(runner.retries, 2);
    expect(runner.timeout, const Duration(minutes: 1));
    env['VITE_API_URL'] = 'https://example.com';
    File('${app.path}/pubspec.yaml').createSync();
    File('${app.path}/lib/main.dart').createSync(recursive: true);
    expect(
      runner.servers.single.command,
      'flutter run -d web-server --web-port=5070',
    );
    env['APP_BASE'] = 'http://localhost:3001';
    expect(runner.servers, isEmpty);
  });
  test('Playwright bond validates the configured engine before launching a process', () async {
    final provider = PlaywrightProvider(
      bridge: File('tool/playwright.mjs'),
      environment: const {'MOL_E2E_BROWSER': 'invalid'},
    );
    setProvider(e2eBond, provider);
    addTearDown(() => unbond(e2eBond));
    expect(getProvider(e2eBond).name, 'playwright');
    await expectLater(getProvider(e2eBond).connect(), throwsArgumentError);
  });
}
