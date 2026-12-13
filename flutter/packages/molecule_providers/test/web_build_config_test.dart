import 'dart:convert';

import 'package:flutter_test/flutter_test.dart';
import 'package:molecule_providers/src/push_service_worker.dart';
import 'package:molecule_providers/src/release_notes_builder.dart';
import 'package:molecule_providers/src/service_worker.dart';
import 'package:molecule_providers/src/web_build_config.dart';

void main() {
  test('Web build config separates sandbox vs standalone security, sets local vs remote proxy changeOrigin, and emits manifest and build artifacts', () {
    const branding = WebBuildBranding(
      appName: 'Acme Studio',
      appDescription: 'Acme creative workspace',
      brandColor: '#6750a4',
    );

    // Standalone developer defaults: localhost, Host allowlist, strict fs, no polling.
    final standalone = resolveWebBuildConfig(
      branding: branding,
      env: {'VITE_ALLOWED_HOSTS': 'myapp.test, dev.lan', 'PORT': '4100'},
      sandboxMarkerExists: false,
    );
    expect(standalone.inMoleculeSandbox, isFalse);
    expect(standalone.host, 'localhost');
    expect(standalone.allowAllHosts, isFalse);
    expect(standalone.allowedHosts, [
      'localhost',
      '.localhost',
      'myapp.test',
      'dev.lan',
    ]);
    expect(standalone.fsStrict, isTrue);
    expect(standalone.watchPolling, isFalse);
    expect(standalone.apiTarget, 'http://localhost:4100');
    expect(standalone.proxy['/api']?.changeOrigin, isFalse);
    expect(standalone.proxy['/health']?.changeOrigin, isFalse);
    expect(standalone.proxy['/socket.io']?.changeOrigin, isTrue);
    expect(standalone.proxy['/socket.io']?.ws, isTrue);
    expect(standalone.headers['Origin-Agent-Cluster'], '?1');
    expect(standalone.port, 3000);
    expect(standalone.previewPort, 4173);
    expect(standalone.openBrowser, isTrue);
    expect(standalone.testExcludes, contains('**/e2e/**'));
    expect(standalone.pwaImportScripts, [pushServiceWorkerFilename]);
    expect(standalone.maximumFileSizeToCacheInBytes, 10 * 1024 * 1024);

    // Sandbox mode: 0.0.0.0, all hosts, fsStrict=false, polling watcher, remote API changeOrigin=true.
    final sandbox = resolveWebBuildConfig(
      branding: branding,
      env: {
        'VITE_API_URL': 'https://api.acme.dev/api',
        'VITE_OPEN': 'false',
        'VITE_PORT': '3100',
        'VITE_PREVIEW_PORT': '4200',
        'VITE_CACHE_DIR': '/tmp/vite-cache',
      },
      sandboxMarkerExists: true,
    );
    expect(sandbox.inMoleculeSandbox, isTrue);
    expect(sandbox.host, '0.0.0.0');
    expect(sandbox.allowAllHosts, isTrue);
    expect(sandbox.fsStrict, isFalse);
    expect(sandbox.watchPolling, isTrue);
    expect(sandbox.apiTarget, 'https://api.acme.dev');
    expect(sandbox.proxy['/api']?.changeOrigin, isTrue);
    expect(sandbox.proxy['/health']?.changeOrigin, isTrue);
    expect(sandbox.openBrowser, isFalse);
    expect(sandbox.port, 3100);
    expect(sandbox.previewPort, 4200);
    expect(sandbox.cacheDir, '/tmp/vite-cache');

    // Explicit VITE_WATCH_POLLING=0 overrides sandbox polling; wildcard VITE_ALLOWED_HOSTS=* unlocks standalone.
    final overridden = resolveWebBuildConfig(
      branding: branding,
      env: {'VITE_ALLOWED_HOSTS': '*', 'VITE_WATCH_POLLING': '0'},
      sandboxMarkerExists: true,
    );
    expect(overridden.watchPolling, isFalse);
    final wildcardStandalone = resolveWebBuildConfig(
      branding: branding,
      env: {'VITE_ALLOWED_HOSTS': '*'},
      sandboxMarkerExists: false,
    );
    expect(wildcardStandalone.allowAllHosts, isTrue);

    // Manifest & build artifacts bundle.
    final notes = const ReleaseNotes(
      builtAt: '2026-04-01T12:00:00Z',
      entries: [
        ReleaseNoteEntry(
          type: ReleaseNoteType.feat,
          time: '2026-04-01T11:30:00Z',
          text: 'Add offline export',
        ),
      ],
    );
    final bundle = buildWebArtifacts(
      config: standalone,
      buildId: 'sha-99',
      version: '2.3.0',
      releaseNotes: notes,
      indexHtml: '<!doctype html><html><head></head><body></body></html>',
      precacheAssets: ['main.dart.js'],
      commitHash: 'deadbeef',
      branch: 'main',
    );
    final manifest = jsonDecode(bundle.manifestJson) as Map<String, dynamic>;
    expect(manifest['name'], 'Acme Studio');
    expect(manifest['theme_color'], '#6750a4');
    expect((manifest['icons'] as List).length, 3);
    final versionMap = jsonDecode(bundle.versionJson) as Map<String, dynamic>;
    expect(versionMap['buildId'], 'sha-99');
    expect(versionMap['commitHash'], 'deadbeef');
    expect(bundle.indexHtml, contains('molecule-build-time'));
    expect(bundle.serviceWorkerJs, contains('importScripts("push-sw.js");'));
    expect(bundle.pushServiceWorkerJs, contains('normalizePushPayload'));
  });

  test('Web build config compiles globs, aggregates transitive PWA rules, filters shell precache, and resolves singleton dedupe/locale optimization', () {
    final wasmGlob = globToRegExp('**/sqlite3-*.{wasm,js}');
    expect(wasmGlob.hasMatch('assets/sqlite3-ab12.wasm'), isTrue);
    expect(wasmGlob.hasMatch('sqlite3-x.js'), isTrue);
    expect(wasmGlob.hasMatch('assets/sqlite3-ab12.css'), isFalse);

    final manifests = <String, Map<String, dynamic>>{
      '@molecule/app-local-database-sqlite-wasm': {
        'dependencies': {'@molecule/app-local-blob-store-web': '1.0.0'},
        'molecule': {
          'pwaPrecache': ['**/sqlite3-*.wasm', 'assets/db-worker-*.js'],
          'pwaRuntimeCaching': [
            {
              'urlPattern': r'\.wasm$',
              'handler': 'CacheFirst',
              'cacheName': 'wasm-assets',
            },
          ],
          'viteOptimizeInclude': ['sql.js'],
        },
      },
      '@molecule/app-local-blob-store-web': {
        'molecule': {
          'pwaPrecache': ['assets/blob-worker-*.js'],
        },
      },
      '@molecule/app-vue': {
        'molecule': {
          'vitestSetupFiles': ['@molecule/app-vue/testing/setup'],
        },
      },
    };

    final rules = collectDeclaredPwaRules(
      packageManifests: manifests,
      rootMoleculePackages: ['@molecule/app-local-database-sqlite-wasm'],
    );
    expect(rules.precache, [
      '**/sqlite3-*.wasm',
      'assets/db-worker-*.js',
      'assets/blob-worker-*.js',
    ]);
    expect(rules.precachePackages, [
      '@molecule/app-local-database-sqlite-wasm',
      '@molecule/app-local-blob-store-web',
    ]);
    expect(rules.runtimeCaching, hasLength(1));
    expect(rules.runtimeCaching.single.handler, WorkboxCacheHandler.cacheFirst);

    // Invalid pwaRuntimeCaching throws FormatException.
    expect(
      () => collectDeclaredPwaRules(
        packageManifests: {
          '@molecule/bad': {
            'molecule': {
              'pwaRuntimeCaching': [
                {'urlPattern': '[unterminated', 'handler': 'CacheFirst'},
              ],
            },
          },
        },
        rootMoleculePackages: ['@molecule/bad'],
      ),
      throwsFormatException,
    );

    // Shell-only precache manifest transform keeps HTML, page-load chunks, and extra precache globs, drops lazy chunks & unmatched wasm.
    final filtered = filterPrecacheManifest(
      const [
        ServiceWorkerPrecacheEntry(url: 'index.html', revision: '1'),
        ServiceWorkerPrecacheEntry(url: 'assets/index-abc.js', revision: null),
        ServiceWorkerPrecacheEntry(
          url: 'assets/lazy-route-123.js',
          revision: null,
        ),
        ServiceWorkerPrecacheEntry(
          url: 'assets/sqlite3-v1.wasm',
          revision: null,
        ),
        ServiceWorkerPrecacheEntry(url: 'assets/other.wasm', revision: null),
      ],
      pageLoadFiles: {'assets/index-abc.js'},
      extraPrecache: ['**/sqlite3-*.wasm'],
    );
    expect(filtered.map((e) => e.url), [
      'index.html',
      'assets/index-abc.js',
      'assets/sqlite3-v1.wasm',
    ]);

    // Dependency optimization: exclude all @molecule/* except @molecule/app-locales-*, dedupe all.
    final opt = resolveDependencyOptimization(
      installedMoleculePackages: [
        '@molecule/app-bond',
        '@molecule/app-locales-common',
        '@molecule/app-local-database-sqlite-wasm',
        '@molecule/app-vue',
      ],
      appDependencies: [
        '@molecule/app-bond',
        '@molecule/app-locales-common',
        '@molecule/app-vue',
      ],
      packageManifests: manifests,
      installedPackages: {'react', 'sql.js'},
    );
    expect(opt.exclude, contains('@molecule/app-bond'));
    expect(opt.exclude, isNot(contains('@molecule/app-locales-common')));
    expect(opt.include, contains('@molecule/app-locales-common'));
    expect(opt.include, contains('sql.js'));
    expect(opt.include, contains('react'));
    expect(opt.include, isNot(contains('react-dom')));
    expect(opt.dedupe, containsAll(['react', 'vue', '@molecule/app-bond']));
    expect(opt.vitestSetupFiles, ['@molecule/app-vue/testing/setup']);
  });

  test('Web build config audits missing root-relative images, flags unreached sources and generated mlcl clients, and handles passesWithNoTestFiles', () {
    final missingAssets = auditRootRelativeAssets(
      sourceFiles: {
        'src/Hero.tsx': '''
// comment mentioning "/ignored.png"
const logo = "/logo.svg";
const banner = "/missing-banner.webp?v=2";
const apiImg = "/api/avatars/1.png";
const dyn = `/icons/\${name}.svg`;
''',
      },
      builtOutputFiles: {'/logo.svg'},
    );
    expect(missingAssets, hasLength(1));
    expect(missingAssets.single.file, 'src/Hero.tsx');
    expect(missingAssets.single.line, 3);
    expect(missingAssets.single.assetPath, '/missing-banner.webp?v=2');
    expect(
      missingAssets.single.message,
      contains('public/missing-banner.webp'),
    );

    final unreached = auditUnreachedSourceFiles(
      srcFiles: {
        'src/main.tsx': 'export const app = 1;',
        'src/unused.ts': 'export const orphan = 2;',
        'src/testHelper.ts': 'export const fixture = 3;',
        'src/main.test.ts': 'test("ok", () => {});',
        'src/api/comments.ts': '''/**
 * Generated by mlcl — supported client for comments API.
 */
export function useComments() {}
export const useCreateComment = () => {};
''',
      },
      reachedFiles: {'src/main.tsx'},
      testReachedFiles: {'src/testHelper.ts'},
      appEntry: 'src/main.tsx',
    );
    expect(unreached, hasLength(2));
    final clientDiag = unreached.firstWhere((d) => d.isGeneratedClient);
    expect(clientDiag.file, 'src/api/comments.ts');
    expect(clientDiag.hooks, ['useComments', 'useCreateComment']);
    expect(clientDiag.message, contains('keep the file'));
    final orphanDiag = unreached.firstWhere((d) => !d.isGeneratedClient);
    expect(orphanDiag.file, 'src/unused.ts');
    expect(orphanDiag.message, contains('src/main.tsx'));

    expect(passesWithNoTestFiles(['run'], underTestRunner: true), isTrue);
    expect(
      passesWithNoTestFiles([
        'run',
        '--reporter',
        'dot',
      ], underTestRunner: true),
      isTrue,
    );
    expect(
      passesWithNoTestFiles(['run', 'src/foo.test.ts'], underTestRunner: true),
      isFalse,
    );
    expect(passesWithNoTestFiles(['run'], underTestRunner: false), isFalse);
  });
}
