import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:molecule_providers/e2e_preview.dart';

void main() {
  test('Preview prioritizes explicit pages then recent visible tabs and rejects invalid settings', () {
    final pages = [
      {'id': 'hidden', 'lastSeen': 10, 'hidden': true},
      {'id': 'older', 'lastSeen': 1},
      {'id': 'recent', 'lastSeen': 9},
    ];
    expect(selectPreviewPage(pages), 'recent');
    expect(selectPreviewPage(pages, preferred: 'hidden'), 'hidden');
    expect(selectPreviewPage(pages, preferred: 'missing'), 'recent');
    expect(selectPreviewPage([pages.first]), 'hidden');
    expect(selectPreviewPage([]), isNull);
    expect(() => PreviewProvider(port: 0, token: 'value'), throwsArgumentError);
    expect(() => PreviewProvider(port: 3000, token: ''), throwsArgumentError);
  });

  test('stripPreviewBridges, dropBridgeAssets and assertNoBridgeReferences protect production HTML', () {
    const html = '''<!doctype html>
<html>
<head>
  <!-- mol:fonts -->
  <link rel="stylesheet" href="/fonts.css">
  <!-- mol:preview-bridge:start -->
  <script src="/__mol/bridges/preview.js"></script>
  <!-- mol:preview-bridge:end -->
  <!-- mol:nav-bridge -->
  <script>window.parent.postMessage('nav', '*')</script>
  <script src="/__mol/e2e-client.js"></script>
  <!-- mol:runtime-shim -->
</head>
<body><div id="root"></div></body>
</html>''';
    final stripped = stripPreviewBridges(html);
    expect(stripped, contains('<!-- mol:fonts -->'));
    expect(stripped, contains('/fonts.css'));
    expect(stripped, isNot(contains('/__mol/')));
    expect(stripped, isNot(contains('preview-bridge')));
    expect(stripped, isNot(contains('nav-bridge')));
    expect(stripped, isNot(contains('runtime-shim')));
    expect(e2eDriverBanner, contains('NOT part of your app'));

    final dir = Directory.systemTemp.createTempSync('mol_preview_bridges_');
    addTearDown(() => dir.deleteSync(recursive: true));
    Directory('${dir.path}/__mol/bridges').createSync(recursive: true);
    File('${dir.path}/__mol/bridges/preview.js').writeAsStringSync('// bridge');
    File('${dir.path}/index.html').writeAsStringSync(html);
    expect(() => assertNoBridgeReferences(dir), throwsStateError);

    File('${dir.path}/index.html').writeAsStringSync(stripped);
    dropBridgeAssets(dir);
    expect(Directory('${dir.path}/__mol').existsSync(), isFalse);
    assertNoBridgeReferences(dir);
  });

  test('PreviewConsoleLogWriter formats console/pageerror entries and truncates tail at maxBytes', () {
    final now = DateTime.utc(2026, 3, 1, 12, 0, 0);
    expect(
      formatPreviewLogEntry({
        'event': 'console',
        'type': 'warning',
        'text': 'heads up',
      }, now: now),
      '[2026-03-01T12:00:00.000Z] [warn] heads up\n',
    );
    expect(
      formatPreviewLogEntry({
        'event': 'pageerror',
        'message': 'boom',
        'url': 'app.js',
        'lineNumber': 9,
      }, now: now),
      '[2026-03-01T12:00:00.000Z] [error] Uncaught: boom (app.js:9)\n',
    );
    expect(formatPreviewLogEntry({'event': 'navigated'}), isNull);

    final dir = Directory.systemTemp.createTempSync('mol_preview_log_');
    addTearDown(() => dir.deleteSync(recursive: true));
    final file = File('${dir.path}/browser.log');
    final writer = PreviewConsoleLogWriter(file, maxBytes: 120);
    for (var i = 0; i < 6; i++) {
      writer.write({
        'event': 'console',
        'type': 'log',
        'text': 'entry-$i-${'x' * 30}',
      }, now: now);
    }
    expect(file.lengthSync(), lessThanOrEqualTo(120));
    expect(file.readAsStringSync(), contains('entry-5-'));
  });
}
