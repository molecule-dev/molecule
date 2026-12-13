import 'dart:convert';

import 'push_service_worker.dart';
import 'release_notes_builder.dart';
import 'service_worker.dart';

/// Default maximum individual precache file size (10 MiB), matching
/// `@molecule/app-vite-config-default`.
const int defaultMaxPrecacheFileSizeBytes = 10 * 1024 * 1024;

/// Default dev-server warmup files for web builds.
const List<String> defaultWebBuildWarmupFiles = [
  'src/main.tsx',
  'src/App.tsx',
  'src/bonds/*.ts',
];

/// Framework runtime packages deduped to one module identity per app.
const List<String> frameworkRuntimePackages = [
  'react',
  'react-dom',
  'react-router',
  'react-router-dom',
  'vue',
  'vue-router',
  'svelte',
  'solid-js',
  '@solidjs/router',
  '@angular/core',
  '@angular/common',
  '@angular/router',
  '@angular/platform-browser',
  'rxjs',
];

/// Default Vite/Vitest test exclude globs keeping Playwright `e2e/` specs out
/// of unit test runs.
const List<String> defaultWebTestExcludes = [
  '**/node_modules/**',
  '**/.git/**',
  '**/dist/**',
  '**/e2e/**',
];

/// Navigation fallback denylist regex sources so server routes always hit the
/// network on document loads.
const List<String> defaultNavigateFallbackDenylist = [
  r'^/(?:api|health|socket\.io)(?:/|\?|$)',
];

/// Default PWA include-assets globs (excluding Apple splash launch artwork).
const List<String> defaultPwaIncludeAssets = [
  'icons/*.svg',
  '!icons/splash-+([0-9])x+([0-9]).svg',
  'favicon.svg',
  'og-image.svg',
];

/// Isolation header set on both dev and preview servers.
const Map<String, String> defaultOriginIsolationHeaders = {
  'Origin-Agent-Cluster': '?1',
};

/// Branding strings used in the generated Web App Manifest.
class WebBuildBranding {
  const WebBuildBranding({
    required this.appName,
    required this.appDescription,
    required this.brandColor,
    this.backgroundColor = '#ffffff',
    this.startUrl = '/',
    this.display = 'standalone',
  });

  final String appName;
  final String appDescription;
  final String brandColor;
  final String backgroundColor;
  final String startUrl;
  final String display;
}

/// Builds the canonical PWA `manifest.webmanifest` / `manifest.json` map.
Map<String, dynamic> buildWebAppManifest(WebBuildBranding branding) => {
  'name': branding.appName,
  'short_name': branding.appName,
  'description': branding.appDescription,
  'theme_color': branding.brandColor,
  'background_color': branding.backgroundColor,
  'display': branding.display,
  'start_url': branding.startUrl,
  'icons': [
    {'src': '/icons/icon-192.svg', 'sizes': '192x192', 'type': 'image/svg+xml'},
    {'src': '/icons/icon-512.svg', 'sizes': '512x512', 'type': 'image/svg+xml'},
    {
      'src': '/icons/icon-512.svg',
      'sizes': '512x512',
      'type': 'image/svg+xml',
      'purpose': 'maskable',
    },
  ],
};

/// Workbox runtime-caching strategies supported in package declarations.
enum WorkboxCacheHandler {
  cacheFirst('CacheFirst'),
  cacheOnly('CacheOnly'),
  networkFirst('NetworkFirst'),
  networkOnly('NetworkOnly'),
  staleWhileRevalidate('StaleWhileRevalidate');

  const WorkboxCacheHandler(this.wireName);
  final String wireName;

  static WorkboxCacheHandler? parse(String? raw) {
    for (final value in values) {
      if (value.wireName == raw) return value;
    }
    return null;
  }
}

/// Serializable Workbox runtime-caching rule declared by a `@molecule/*`
/// package under `molecule.pwaRuntimeCaching` or passed explicitly.
class PackagePwaRuntimeCachingRule {
  const PackagePwaRuntimeCachingRule({
    required this.urlPattern,
    required this.handler,
    this.cacheName,
  });

  final String urlPattern;
  final WorkboxCacheHandler handler;
  final String? cacheName;

  RegExp compilePattern() => RegExp(urlPattern);

  Map<String, dynamic> toJson() => {
    'urlPattern': urlPattern,
    'handler': handler.wireName,
    if (cacheName != null) 'cacheName': cacheName,
  };

  @override
  bool operator ==(Object other) =>
      other is PackagePwaRuntimeCachingRule &&
      other.urlPattern == urlPattern &&
      other.handler == handler &&
      other.cacheName == cacheName;

  @override
  int get hashCode => Object.hash(urlPattern, handler, cacheName);
}

/// PWA caching options accepted by [resolveWebBuildConfig].
class WebBuildPwaOptions {
  const WebBuildPwaOptions({
    this.precache = const [],
    this.runtimeCaching = const [],
    this.maximumFileSizeToCacheInBytes = defaultMaxPrecacheFileSizeBytes,
  });

  final List<Pattern> precache;
  final List<PackagePwaRuntimeCachingRule> runtimeCaching;
  final int maximumFileSizeToCacheInBytes;
}

/// Compiles a relative-path glob pattern (`*`, `**`, `?`, `{a,b}`) into an
/// anchored [RegExp] matching Workbox precache entry URLs.
RegExp globToRegExp(String glob) {
  final normalized = glob.replaceFirst(RegExp(r'^/+'), '');
  final pattern = StringBuffer('^');
  for (var i = 0; i < normalized.length; i++) {
    final ch = normalized[i];
    if (ch == '*') {
      if (i + 1 < normalized.length && normalized[i + 1] == '*') {
        if (i + 2 < normalized.length && normalized[i + 2] == '/') {
          pattern.write('(?:.*/)?');
          i += 2;
        } else {
          pattern.write('.*');
          i += 1;
        }
      } else {
        pattern.write('[^/]*');
      }
    } else if (ch == '?') {
      pattern.write('[^/]');
    } else if (ch == '{') {
      final close = normalized.indexOf('}', i + 1);
      if (close > i) {
        final alts = normalized
            .substring(i + 1, close)
            .split(',')
            .map(RegExp.escape);
        pattern.write('(?:${alts.join('|')})');
        i = close;
      } else {
        pattern.write(r'\{');
      }
    } else {
      pattern.write(RegExp.escape(ch));
    }
  }
  pattern.write(r'$');
  return RegExp(pattern.toString());
}

/// Aggregated PWA precache globs, runtime-caching rules, and owning packages
/// collected from transitive `@molecule/*` package manifests.
class DeclaredPwaRules {
  const DeclaredPwaRules({
    required this.precache,
    required this.precachePackages,
    required this.runtimeCaching,
  });

  final List<String> precache;
  final List<String> precachePackages;
  final List<PackagePwaRuntimeCachingRule> runtimeCaching;
}

/// Collects and validates `molecule.pwaPrecache` and `molecule.pwaRuntimeCaching`
/// across [rootMoleculePackages] and their transitive `@molecule/*` dependencies.
DeclaredPwaRules collectDeclaredPwaRules({
  required Map<String, Map<String, dynamic>> packageManifests,
  required Iterable<String> rootMoleculePackages,
}) {
  final precache = <String>[];
  final precachePackages = <String>[];
  final runtimeCaching = <PackagePwaRuntimeCachingRule>[];
  final seenRules = <String>{};
  final visited = <String>{};
  final queue = <String>[...rootMoleculePackages];

  while (queue.isNotEmpty) {
    final name = queue.removeAt(0);
    if (!visited.add(name)) continue;
    final manifest = packageManifests[name];
    if (manifest == null) continue;

    final deps = manifest['dependencies'];
    if (deps is Map) {
      for (final dep in deps.keys.map((k) => '$k')) {
        if (dep.startsWith('@molecule/') && !visited.contains(dep)) {
          queue.add(dep);
        }
      }
    }

    final molecule = manifest['molecule'];
    if (molecule is! Map) continue;

    if (molecule.containsKey('pwaPrecache') &&
        molecule['pwaPrecache'] != null) {
      final raw = molecule['pwaPrecache'];
      if (raw is! List || !raw.every((item) => item is String)) {
        throw FormatException(
          "[vite-config-default] $name's package.json molecule.pwaPrecache must be a list of glob strings.",
        );
      }
      for (final glob in raw.cast<String>()) {
        if (!precache.contains(glob)) precache.add(glob);
      }
      if (raw.isNotEmpty && !precachePackages.contains(name)) {
        precachePackages.add(name);
      }
    }

    if (molecule.containsKey('pwaRuntimeCaching') &&
        molecule['pwaRuntimeCaching'] != null) {
      final rawList = molecule['pwaRuntimeCaching'];
      if (rawList is! List) {
        throw FormatException(
          "[vite-config-default] $name's package.json molecule.pwaRuntimeCaching must be a list of runtime-caching rules.",
        );
      }
      for (final rawRule in rawList) {
        if (rawRule is! Map) {
          throw FormatException(
            "[vite-config-default] $name's package.json molecule.pwaRuntimeCaching entry must specify { urlPattern, handler, cacheName? }.",
          );
        }
        final urlPattern = rawRule['urlPattern'];
        final handler = WorkboxCacheHandler.parse(
          rawRule['handler'] is String ? rawRule['handler'] as String : null,
        );
        final cacheName = rawRule['cacheName'];
        if (urlPattern is! String ||
            urlPattern.isEmpty ||
            handler == null ||
            (cacheName != null && cacheName is! String)) {
          throw FormatException(
            "[vite-config-default] $name's package.json molecule.pwaRuntimeCaching entry must specify { urlPattern, handler, cacheName? }.",
          );
        }
        try {
          RegExp(urlPattern);
        } catch (_) {
          throw FormatException(
            '[vite-config-default] $name\'s package.json molecule.pwaRuntimeCaching urlPattern "$urlPattern" is not a valid RegExp.',
          );
        }
        final key = '$urlPattern\x00${handler.wireName}\x00${cacheName ?? ''}';
        if (seenRules.add(key)) {
          runtimeCaching.add(
            PackagePwaRuntimeCachingRule(
              urlPattern: urlPattern,
              handler: handler,
              cacheName: cacheName as String?,
            ),
          );
        }
      }
    }
  }

  return DeclaredPwaRules(
    precache: precache,
    precachePackages: precachePackages,
    runtimeCaching: runtimeCaching,
  );
}

/// Applies `@molecule/app-vite-config-default`'s shell-only precache manifest
/// filter: keeps entries matching [extraPrecache], drops `.wasm` unless matched
/// explicitly, and keeps non-`assets/*.(js|mjs|css)` files or files in
/// [pageLoadFiles].
List<ServiceWorkerPrecacheEntry> filterPrecacheManifest(
  List<ServiceWorkerPrecacheEntry> entries, {
  required Set<String> pageLoadFiles,
  List<Pattern> extraPrecache = const [],
}) {
  final matchers = extraPrecache
      .map((entry) => entry is String ? globToRegExp(entry) : entry)
      .toList();
  bool matchesExtra(String url) =>
      matchers.any((m) => m.allMatches(url).isNotEmpty);
  final assetCode = RegExp(r'^assets/.*\.(?:js|mjs|css)$');
  return entries.where((entry) {
    if (matchesExtra(entry.url)) return true;
    if (entry.url.endsWith('.wasm')) return false;
    return !assetCode.hasMatch(entry.url) || pageLoadFiles.contains(entry.url);
  }).toList();
}

/// Proxy route configuration shared by dev and preview servers.
class WebProxyTarget {
  const WebProxyTarget({
    required this.target,
    required this.changeOrigin,
    this.ws = false,
  });

  final String target;
  final bool changeOrigin;
  final bool ws;

  Map<String, dynamic> toJson() => {
    'target': target,
    'changeOrigin': changeOrigin,
    if (ws) 'ws': true,
  };
}

/// Dependency pre-bundling and module-identity dedupe plan.
class DependencyOptimizationPlan {
  const DependencyOptimizationPlan({
    required this.dedupe,
    required this.exclude,
    required this.include,
    required this.vitestSetupFiles,
  });

  final List<String> dedupe;
  final List<String> exclude;
  final List<String> include;
  final List<String> vitestSetupFiles;
}

/// Resolves `resolve.dedupe`, `optimizeDeps.exclude`, `optimizeDeps.include`,
/// and `test.setupFiles` with Molecule's singleton-preservation rules:
/// - All `@molecule/*` packages are deduped and excluded from pre-bundling
/// - `@molecule/app-locales-*` pure-data bonds are exempted from exclusion and
///   included when declared by the app
/// - `molecule.viteOptimizeInclude` and `molecule.vitestSetupFiles` are
///   aggregated from installed/declared package manifests.
DependencyOptimizationPlan resolveDependencyOptimization({
  required Iterable<String> installedMoleculePackages,
  required Iterable<String> appDependencies,
  Iterable<String> appDevDependencies = const [],
  Map<String, Map<String, dynamic>> packageManifests = const {},
  Set<String> installedPackages = const {},
}) {
  bool isLocaleBond(String name) => name.startsWith('@molecule/app-locales-');

  final moleculePkgs = installedMoleculePackages.toList();
  final localePkgs = appDependencies.where(isLocaleBond).toList();
  final declaredMolecule = [
    ...appDependencies,
    ...appDevDependencies,
  ].where((name) => name.startsWith('@molecule/')).toList();

  final optimizeIncludes = <String>{};
  for (final pkg in moleculePkgs) {
    final manifest = packageManifests[pkg];
    final molecule = manifest?['molecule'];
    if (molecule is Map && molecule['viteOptimizeInclude'] is List) {
      for (final item in (molecule['viteOptimizeInclude'] as List)) {
        if (item is String) optimizeIncludes.add(item);
      }
    }
  }

  final vitestSetupFiles = <String>[];
  for (final pkg in declaredMolecule) {
    final manifest = packageManifests[pkg];
    final molecule = manifest?['molecule'];
    if (molecule is Map && molecule.containsKey('vitestSetupFiles')) {
      final setup = molecule['vitestSetupFiles'];
      if (setup != null) {
        if (setup is! List || !setup.every((item) => item is String)) {
          throw FormatException(
            "[vite-config-default] $pkg's package.json molecule.vitestSetupFiles must be a list of module specifiers.",
          );
        }
        for (final file in setup.cast<String>()) {
          if (!vitestSetupFiles.contains(file)) vitestSetupFiles.add(file);
        }
      }
    }
  }

  const baseIncludes = [
    'react',
    'react-dom',
    'react-dom/client',
    'react/jsx-runtime',
    'react/jsx-dev-runtime',
    'html-parse-stringify',
    'use-sync-external-store',
    'use-sync-external-store/shim',
    'use-sync-external-store/shim/with-selector',
  ];

  bool isSpecInstalled(String spec) {
    if (localePkgs.contains(spec)) return true;
    if (installedPackages.isEmpty) return true;
    final parts = spec.split('/');
    final pkgName = spec.startsWith('@') && parts.length >= 2
        ? '${parts[0]}/${parts[1]}'
        : parts.first;
    return installedPackages.contains(pkgName);
  }

  final include = <String>[];
  for (final spec in [...localePkgs, ...baseIncludes, ...optimizeIncludes]) {
    if (isSpecInstalled(spec) && !include.contains(spec)) {
      include.add(spec);
    }
  }

  return DependencyOptimizationPlan(
    dedupe: [...frameworkRuntimePackages, ...moleculePkgs],
    exclude: moleculePkgs.where((name) => !isLocaleBond(name)).toList(),
    include: include,
    vitestSetupFiles: vitestSetupFiles,
  );
}

/// Complete resolved web build & dev/preview server configuration matching
/// `@molecule/app-vite-config-default`.
class ResolvedWebBuildConfig {
  const ResolvedWebBuildConfig({
    required this.inMoleculeSandbox,
    required this.host,
    required this.port,
    required this.previewPort,
    required this.openBrowser,
    required this.allowAllHosts,
    required this.allowedHosts,
    required this.fsStrict,
    required this.watchPolling,
    required this.apiTarget,
    required this.proxy,
    required this.headers,
    required this.cacheDir,
    required this.envPrefix,
    required this.outDir,
    required this.sourcemap,
    required this.manifest,
    required this.pwaImportScripts,
    required this.navigateFallbackDenylist,
    required this.maximumFileSizeToCacheInBytes,
    required this.pwaPrecacheGlobs,
    required this.pwaRuntimeCaching,
    required this.optimization,
    required this.testExcludes,
    required this.warmupClientFiles,
  });

  final bool inMoleculeSandbox;
  final String host;
  final int port;
  final int previewPort;
  final bool openBrowser;
  final bool allowAllHosts;
  final List<String> allowedHosts;
  final bool fsStrict;
  final bool watchPolling;
  final String apiTarget;
  final Map<String, WebProxyTarget> proxy;
  final Map<String, String> headers;
  final String? cacheDir;
  final String envPrefix;
  final String outDir;
  final bool sourcemap;
  final Map<String, dynamic> manifest;
  final List<String> pwaImportScripts;
  final List<String> navigateFallbackDenylist;
  final int maximumFileSizeToCacheInBytes;
  final List<String> pwaPrecacheGlobs;
  final List<PackagePwaRuntimeCachingRule> pwaRuntimeCaching;
  final DependencyOptimizationPlan optimization;
  final List<String> testExcludes;
  final List<String> warmupClientFiles;

  /// Serializes `version.json` payload for the build output.
  static String buildVersionJson({
    required String buildId,
    required String version,
    String? buildTime,
    String? commitHash,
    String? branch,
  }) => jsonEncode({
    'buildId': buildId,
    'version': version,
    if (buildTime != null) 'buildTime': buildTime,
    if (commitHash != null) 'commitHash': commitHash,
    if (branch != null) 'branch': branch,
  });
}

/// Resolves the canonical Molecule web build configuration from branding,
/// environment variables, sandbox marker, and installed package manifests.
ResolvedWebBuildConfig resolveWebBuildConfig({
  required WebBuildBranding branding,
  Map<String, String> env = const {},
  bool sandboxMarkerExists = false,
  WebBuildPwaOptions pwa = const WebBuildPwaOptions(),
  Iterable<String> installedMoleculePackages = const [],
  Iterable<String> appDependencies = const [],
  Iterable<String> appDevDependencies = const [],
  Map<String, Map<String, dynamic>> packageManifests = const {},
  Set<String> installedPackages = const {},
  List<String> warmup = defaultWebBuildWarmupFiles,
}) {
  final inSandbox = sandboxMarkerExists || env.containsKey('VITE_HOST');

  final rawPolling = env['VITE_WATCH_POLLING'];
  final watchPolling = rawPolling == null
      ? inSandbox
      : rawPolling != '0' && rawPolling != 'false';

  final extraAllowedHosts = (env['VITE_ALLOWED_HOSTS'] ?? '')
      .split(',')
      .map((h) => h.trim())
      .where((h) => h.isNotEmpty)
      .toList();

  final viteHost = env['VITE_HOST'];
  final host = (viteHost != null && viteHost.isNotEmpty)
      ? viteHost
      : (inSandbox ? '0.0.0.0' : 'localhost');

  final allowAllHosts = inSandbox || extraAllowedHosts.contains('*');
  final allowedHosts = allowAllHosts
      ? const <String>[]
      : ['localhost', '.localhost', ...extraAllowedHosts];

  final apiEnv = env['VITE_API_URL'];
  final apiPort = env['PORT'] ?? '4000';
  final apiTarget = (apiEnv != null && apiEnv.isNotEmpty)
      ? apiEnv.replaceFirst(RegExp(r'/api$'), '')
      : 'http://localhost:$apiPort';

  final isLocalApi = RegExp(
    r'^https?://(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?(?:/|$)',
    caseSensitive: false,
  ).hasMatch(apiTarget);

  final proxy = <String, WebProxyTarget>{
    '/api': WebProxyTarget(target: apiTarget, changeOrigin: !isLocalApi),
    '/health': WebProxyTarget(target: apiTarget, changeOrigin: !isLocalApi),
    '/socket.io': WebProxyTarget(
      target: apiTarget,
      changeOrigin: true,
      ws: true,
    ),
  };

  final declaredMolecule = [
    ...appDependencies,
    ...appDevDependencies,
  ].where((name) => name.startsWith('@molecule/'));

  final declaredPwa = collectDeclaredPwaRules(
    packageManifests: packageManifests,
    rootMoleculePackages: declaredMolecule,
  );

  final precacheGlobs = <String>[...declaredPwa.precache];
  var hasRegExpPrecache = false;
  for (final entry in pwa.precache) {
    if (entry is String) {
      if (!precacheGlobs.contains(entry)) precacheGlobs.add(entry);
    } else {
      hasRegExpPrecache = true;
    }
  }
  if (hasRegExpPrecache && !precacheGlobs.contains('**/*.{js,mjs,css,wasm}')) {
    precacheGlobs.add('**/*.{js,mjs,css,wasm}');
  }

  final optimization = resolveDependencyOptimization(
    installedMoleculePackages: installedMoleculePackages,
    appDependencies: appDependencies,
    appDevDependencies: appDevDependencies,
    packageManifests: packageManifests,
    installedPackages: installedPackages,
  );

  return ResolvedWebBuildConfig(
    inMoleculeSandbox: inSandbox,
    host: host,
    port: int.tryParse(env['VITE_PORT'] ?? '') ?? 3000,
    previewPort: int.tryParse(env['VITE_PREVIEW_PORT'] ?? '') ?? 4173,
    openBrowser: env['VITE_OPEN'] != 'false' && env['BROWSER'] != 'none',
    allowAllHosts: allowAllHosts,
    allowedHosts: allowedHosts,
    fsStrict: !inSandbox,
    watchPolling: watchPolling,
    apiTarget: apiTarget,
    proxy: proxy,
    headers: defaultOriginIsolationHeaders,
    cacheDir: env['VITE_CACHE_DIR']?.isEmpty == true
        ? null
        : env['VITE_CACHE_DIR'],
    envPrefix: 'VITE_',
    outDir: 'dist',
    sourcemap: true,
    manifest: buildWebAppManifest(branding),
    pwaImportScripts: const [pushServiceWorkerFilename],
    navigateFallbackDenylist: defaultNavigateFallbackDenylist,
    maximumFileSizeToCacheInBytes: pwa.maximumFileSizeToCacheInBytes,
    pwaPrecacheGlobs: precacheGlobs,
    pwaRuntimeCaching: [...declaredPwa.runtimeCaching, ...pwa.runtimeCaching],
    optimization: optimization,
    testExcludes: defaultWebTestExcludes,
    warmupClientFiles: warmup,
  );
}

/// Diagnostic reported by [auditRootRelativeAssets] when a source module names
/// a root-relative image absent from build outputs.
class MissingRootAssetDiagnostic {
  const MissingRootAssetDiagnostic({
    required this.file,
    required this.line,
    required this.assetPath,
    required this.message,
  });

  final String file;
  final int line;
  final String assetPath;
  final String message;
}

final RegExp _rootAssetLiteral = RegExp(
  r'''(?:"|'|`)(/(?!/)(?:[^"'`\\\r\n]*?)\.(?:svg|png|jpe?g|gif|webp|avif|ico)(?:[?#][^"'`\\\r\n]*)?)(?:"|'|`)''',
  caseSensitive: false,
);

/// Checks app source files for root-relative image references absent from
/// [builtOutputFiles], ignoring proxied routes, external URLs, comments, and
/// interpolated template literals.
List<MissingRootAssetDiagnostic> auditRootRelativeAssets({
  required Map<String, String> sourceFiles,
  required Set<String> builtOutputFiles,
  Iterable<String> proxyPrefixes = const ['/api', '/health', '/socket.io'],
}) {
  final normalizedOutputs = builtOutputFiles
      .map((path) => path.startsWith('/') ? path : '/$path')
      .toSet();
  final proxies = proxyPrefixes.toList();
  final seen = <String, MissingRootAssetDiagnostic>{};

  final sortedFiles = sourceFiles.keys.toList()..sort();
  for (final file in sortedFiles) {
    final raw = sourceFiles[file]!;
    // Strip block and line comments while preserving line counts.
    final stripped = raw
        .replaceAllMapped(
          RegExp(r'/\*[\s\S]*?\*/'),
          (m) => '\n' * ('\n'.allMatches(m.group(0)!).length),
        )
        .replaceAllMapped(
          RegExp(r'(^|[^:\\])//[^\n]*', multiLine: true),
          (m) => m.group(1) ?? '',
        );

    for (final match in _rootAssetLiteral.allMatches(stripped)) {
      final path = match.group(1)!;
      if (path.contains(r'${')) continue;
      final isProxied = proxies.any(
        (prefix) => prefix.startsWith('^')
            ? RegExp(prefix).hasMatch(path)
            : path.startsWith(prefix),
      );
      if (isProxied) continue;
      if (seen.containsKey(path)) continue;

      final line =
          '\n'.allMatches(stripped.substring(0, match.start)).length + 1;
      var pathname = Uri.parse('http://localhost$path').path;
      try {
        pathname = Uri.decodeComponent(pathname);
      } catch (_) {
        // Keep raw pathname when percent-encoding is literal.
      }
      if (!normalizedOutputs.contains(pathname)) {
        seen[path] = MissingRootAssetDiagnostic(
          file: file,
          line: line,
          assetPath: path,
          message:
              '$file:$line names ${jsonEncode(path)}, but the build output has no such file, so the browser gets the index.html fallback. Put it at public$pathname, or import it from src.',
        );
      }
    }
  }
  return seen.values.toList();
}

/// Diagnostic reported by [auditUnreachedSourceFiles].
class UnreachedSourceDiagnostic {
  const UnreachedSourceDiagnostic({
    required this.file,
    required this.isGeneratedClient,
    required this.hooks,
    required this.message,
  });

  final String file;
  final bool isGeneratedClient;
  final List<String> hooks;
  final String message;
}

final RegExp _auxiliaryFilePattern = RegExp(
  r'(?:^|\.)(?:spec|test|stories|config)\.[cm]?[jt]sx?$|(?:^|\.)(?:d|types)\.[cm]?ts$',
  caseSensitive: false,
);
final RegExp _auxiliaryDirSegment = RegExp(
  r'^(?:__(?:tests|mocks|fixtures)__|tests?|fixtures?|e2e|public|node_modules)$',
);
final RegExp _generatedClientHeader = RegExp(
  r'^/\*\*[\s\S]*?\bGenerated by mlcl\b[\s\S]*?\bsupported client\b[\s\S]*?\*/',
);
final RegExp _exportedHookPattern = RegExp(
  r'^export\s+(?:async\s+)?(?:function|const)\s+(use[A-Z]\w*)',
  multiLine: true,
);

/// Audits source files under `src/` that were not reached by the production
/// build graph or excluded test suites, matching `unreached-source-files.ts`.
List<UnreachedSourceDiagnostic> auditUnreachedSourceFiles({
  required Map<String, String> srcFiles,
  required Set<String> reachedFiles,
  Set<String> testReachedFiles = const {},
  String? appEntry,
}) {
  final diagnostics = <UnreachedSourceDiagnostic>[];
  final sorted = srcFiles.keys.toList()..sort();
  final entryText = appEntry != null
      ? 'the app entry ($appEntry) or the route that uses it'
      : 'the app entry or the route that uses it';

  for (final file in sorted) {
    final segments = file.split('/');
    if (segments.any(
      (seg) => seg.startsWith('.') || _auxiliaryDirSegment.hasMatch(seg),
    )) {
      continue;
    }
    if (_auxiliaryFilePattern.hasMatch(segments.last)) continue;
    if (reachedFiles.contains(file) || testReachedFiles.contains(file)) {
      continue;
    }
    final source = srcFiles[file]!;
    if (_generatedClientHeader.hasMatch(source)) {
      final hooks = _exportedHookPattern
          .allMatches(source)
          .map((m) => m.group(1)!)
          .toList();
      final named = hooks.isEmpty ? '' : ' (${hooks.take(6).join(', ')})';
      diagnostics.add(
        UnreachedSourceDiagnostic(
          file: file,
          isGeneratedClient: true,
          hooks: hooks,
          message:
              '[molecule:unreached-source] ${jsonEncode(file)} is the client mlcl generated for the app\'s API routes, and no page imports it. Import its hooks$named in the page that reads or changes that data instead of writing request code by hand; keep the file.',
        ),
      );
    } else {
      diagnostics.add(
        UnreachedSourceDiagnostic(
          file: file,
          isGeneratedClient: false,
          hooks: const [],
          message:
              '[molecule:unreached-source] ${jsonEncode(file)} is outside the Vite build graph. Import it from $entryText, reference it in a loaded page or stylesheet, or remove it.',
        ),
      );
    }
  }
  return diagnostics;
}

/// Mirrors `passesWithNoTestFiles` from `@molecule/app-vite-config-default`:
/// returns `true` for a plain test run naming no positional file filters, and
/// `false` when explicit file/path filters are passed or outside a test runner.
bool passesWithNoTestFiles(List<String> argv, {required bool underTestRunner}) {
  if (!underTestRunner) return false;
  var skipNext = false;
  const valueFlags = {
    '-c',
    '--config',
    '-r',
    '--root',
    '-t',
    '--testNamePattern',
    '--reporter',
    '--environment',
    '--project',
    '--mode',
  };
  for (final arg in argv) {
    if (skipNext) {
      skipNext = false;
      continue;
    }
    if (arg == 'run' || arg == 'watch' || arg == 'related') continue;
    if (valueFlags.contains(arg)) {
      skipNext = true;
      continue;
    }
    if (arg.startsWith('-')) continue;
    return false;
  }
  return true;
}

/// Complete set of web build output artifacts emitted for a Molecule web app.
class WebBuildArtifactBundle {
  const WebBuildArtifactBundle({
    required this.manifestJson,
    required this.versionJson,
    required this.releaseNotes,
    required this.pushServiceWorkerJs,
    required this.serviceWorkerJs,
    required this.indexHtml,
  });

  final String manifestJson;
  final String versionJson;
  final ReleaseNotesBuildArtifacts releaseNotes;
  final String pushServiceWorkerJs;
  final String serviceWorkerJs;
  final String indexHtml;
}

/// Generates all build-time web PWA/version/service-worker artifacts together.
WebBuildArtifactBundle buildWebArtifacts({
  required ResolvedWebBuildConfig config,
  required String buildId,
  required String version,
  required ReleaseNotes releaseNotes,
  required String indexHtml,
  required Iterable<String> precacheAssets,
  String? commitHash,
  String? branch,
  bool includePushServiceWorker = true,
}) {
  final notesArtifacts = createReleaseNotesBuildArtifacts(releaseNotes);
  final stampedHtml = injectBuildTimeMeta(indexHtml, releaseNotes.builtAt);
  final swSource = buildServiceWorker(
    revision: buildId,
    assets: precacheAssets,
    pushNotifications: false,
    importScripts: includePushServiceWorker
        ? const [pushServiceWorkerFilename]
        : const [],
  );
  return WebBuildArtifactBundle(
    manifestJson: jsonEncode(config.manifest),
    versionJson: ResolvedWebBuildConfig.buildVersionJson(
      buildId: buildId,
      version: version,
      buildTime: releaseNotes.builtAt,
      commitHash: commitHash,
      branch: branch,
    ),
    releaseNotes: notesArtifacts,
    pushServiceWorkerJs: pushServiceWorkerSource,
    serviceWorkerJs: swSource,
    indexHtml: stampedHtml,
  );
}
