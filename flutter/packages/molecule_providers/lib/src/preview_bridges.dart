import 'dart:io';

/// Sentinel naming pattern for IDE preview bridges/shims (`mol:<name>-bridge` / `-shim`).
const _sentinel = r'mol:[a-z0-9]+(?:-[a-z0-9]+)*-(?:bridge|shim)';

final _delimitedRegion = RegExp(
  r'[ \t]*<!--\s*(' +
      _sentinel +
      r'):start\s*-->[\s\S]*?<!--\s*\1:end\s*-->[ \t]*\n?',
);

final _sentinelInlineScript = RegExp(
  r'[ \t]*<!--\s*' +
      _sentinel +
      r'\s*-->\s*<script\b(?![^>]*\bsrc\s*=)[^>]*>[\s\S]*?<\/script>[ \t]*\n?',
);

final _bridgeScript = RegExp(
  r'''[ \t]*<script\b[^>]*\bsrc\s*=\s*["'](?:[^"']*\/)?__mol\/[^"']*["'][^>]*>[\s\S]*?<\/script>[ \t]*\n?''',
  caseSensitive: false,
);

final _sentinelComment = RegExp(
  r'[ \t]*<!--\s*' + _sentinel + r'\s*-->[ \t]*\n?',
);

const previewBridgeAssetDir = '__mol';
const previewBridgeUrlMarker = '/__mol/';

/// Header banner prepended to preview driver scripts (`e2e-client.js`, `e2e-runtime.js`).
const e2eDriverBanner = '''/* molecule.dev preview test driver — served by the preview dev server, NOT part of your app.
 * This script exists so the IDE can drive the preview page it is already showing: clicks,
 * fills, assertions and navigation travel over a WebSocket to the test runner.
 * Do not import it, call it, or depend on anything on `window` that it sets. It is not a
 * public API, and a production build never carries it.
 * The browser contract YOUR app must satisfy is in the test suite you were given — its
 * selector/contract document (e.g. SELECTORS.md) and its helpers under specs/e2e/. Read
 * those; reading this file tells you nothing about what the tests need.
 */
''';

/// Removes every molecule preview bridge region, sentinel inline script, `/__mol/`
/// `<script src>` tag, and leftover bridge sentinel comment from [html].
/// Preserves non-bridge markers like `mol:fonts` and `mol:design-resources`.
String stripPreviewBridges(String html) => html
    .replaceAll(_delimitedRegion, '')
    .replaceAll(_sentinelInlineScript, '')
    .replaceAll(_bridgeScript, '')
    .replaceAll(_sentinelComment, '');

/// Deletes the `__mol` bridge asset directory from [outDir] if it exists.
void dropBridgeAssets(Directory outDir) {
  final dir = Directory(
    '${outDir.path}${Platform.pathSeparator}$previewBridgeAssetDir',
  );
  if (dir.existsSync()) {
    dir.deleteSync(recursive: true);
  }
}

/// Verifies no emitted `.html`/`.htm` file under [outDir] references `/__mol/`.
void assertNoBridgeReferences(Directory outDir) {
  if (!outDir.existsSync()) return;
  final offenders = <String>[];
  final htmlPattern = RegExp(r'\.html?$', caseSensitive: false);
  for (final entity in outDir.listSync(recursive: true, followLinks: false)) {
    if (entity is! File) continue;
    if (!htmlPattern.hasMatch(entity.path)) continue;
    if (entity.readAsStringSync().contains(previewBridgeUrlMarker)) {
      final rel = entity.path.startsWith(outDir.path)
          ? entity.path.substring(outDir.path.length + 1)
          : entity.path;
      offenders.add(rel);
    }
  }
  if (offenders.isNotEmpty) {
    throw StateError(
      'Production HTML still references /__mol/ (${offenders.join(', ')}). '
      'stripPreviewBridges must remove every bridge script and sentinel.',
    );
  }
}
