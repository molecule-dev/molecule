import 'dart:convert';

import 'push_service_worker.dart';

/// Common web image extensions matched by the default service worker image
/// cache (lower-case, without leading dot).
const List<String> defaultServiceWorkerImageExtensions = [
  'png',
  'jpg',
  'jpeg',
  'webp',
  'avif',
  'gif',
  'svg',
  'ico',
];

/// Precache manifest entry mirroring Workbox `__WB_MANIFEST` entries.
class ServiceWorkerPrecacheEntry {
  const ServiceWorkerPrecacheEntry({required this.url, this.revision});

  final String url;
  final String? revision;

  Map<String, dynamic> toJson() => {'url': url, 'revision': revision};

  @override
  bool operator ==(Object other) =>
      other is ServiceWorkerPrecacheEntry &&
      other.url == url &&
      other.revision == revision;

  @override
  int get hashCode => Object.hash(url, revision);
}

/// Configuration for `@molecule/app-service-worker-default` parity.
class DefaultServiceWorkerOptions {
  const DefaultServiceWorkerOptions({
    this.navigationFallback,
    this.imageExtensions = defaultServiceWorkerImageExtensions,
    this.imageCacheMaxEntries = 50,
    this.pushNotifications = false,
    this.importScripts = const [],
  });

  final String? navigationFallback;
  final List<String> imageExtensions;
  final int imageCacheMaxEntries;
  final bool pushNotifications;
  final List<String> importScripts;
}

/// Resolves the base-path-aware app-shell navigation fallback from a service
/// worker registration [scope].
///
/// For `https://host/app/` returns `/app/index.html`; falls back to
/// `/index.html` when [scope] is null, empty, or unparseable.
String resolveServiceWorkerNavigationFallback(
  String? scope, {
  String fallback = 'index.html',
}) {
  if (scope != null && scope.isNotEmpty) {
    try {
      final base = Uri.parse(scope);
      if (base.hasScheme && base.hasAuthority) {
        return base.resolve(fallback).path;
      }
    } catch (_) {
      // Malformed scope falls back to root index.html.
    }
  }
  return fallback.startsWith('/') ? fallback : '/$fallback';
}

void _validateScopeRelativeAsset(String file, String name) {
  final uri = Uri.parse(file);
  if (file.isEmpty ||
      uri.hasScheme ||
      uri.hasAuthority ||
      uri.hasFragment ||
      file.startsWith('/') ||
      file.contains('\\') ||
      uri.pathSegments.contains('..') ||
      uri.pathSegments.firstOrNull == 'api') {
    throw ArgumentError.value(
      file,
      name,
      'Expected a public, scope-relative asset',
    );
  }
}

/// Build a scoped browser worker for public Flutter web assets. Change the
/// revision whenever any file changes. Private API responses bypass caches.
///
/// Matches `@molecule/app-service-worker-default` semantics:
/// - Base-path-aware precache and app-shell navigation fallback
/// - Denies caching/navigation fallback on `/api`, `/health`, `/socket.io`, `/_`
/// - Multi-format same-origin image cache (`StaleWhileRevalidate`) with LRU cap
/// - `clients.claim()` on activate + `SKIP_WAITING` and optional `WINDOW_FOCUSED`
/// - Optional web-push + `notificationclick` handler (`pushNotifications: true`)
/// - Optional `importScripts(...)` for external extensions (e.g. `push-sw.js`)
String buildServiceWorker({
  required String revision,
  required Iterable<String> assets,
  String navigationFallback = 'index.html',
  List<String> imageExtensions = defaultServiceWorkerImageExtensions,
  int maxImages = 50,
  bool pushNotifications = false,
  List<String> importScripts = const [],
}) {
  if (revision.isEmpty) throw ArgumentError.value(revision, 'revision');
  if (maxImages < 0) throw RangeError.value(maxImages);
  if (imageExtensions.any((ext) => !RegExp(r'^[a-zA-Z0-9]+$').hasMatch(ext))) {
    throw ArgumentError.value(imageExtensions);
  }
  final files = {navigationFallback, ...assets};
  for (final file in files) {
    _validateScopeRelativeAsset(file, 'assets');
  }
  final scripts = <String>{};
  for (final script in importScripts) {
    _validateScopeRelativeAsset(script, 'importScripts');
    scripts.add(script);
  }
  final config = jsonEncode({
    'revision': revision,
    'assets': files.toList(),
    'fallback': navigationFallback,
    'extensions': imageExtensions.map((ext) => ext.toLowerCase()).toList(),
    'maxImages': maxImages,
    if (pushNotifications) 'pushNotifications': true,
    if (scripts.isNotEmpty) 'importScripts': scripts.toList(),
  });
  final importBlock = scripts.isEmpty
      ? ''
      : 'importScripts(${scripts.map(jsonEncode).join(', ')});\n';
  final pushBlock = pushNotifications ? '\n$pushServiceWorkerSource' : '';
  final focusClear = pushNotifications
      ? r'''
  if (event.data?.type === 'WINDOW_FOCUSED') {
    event.waitUntil(
      self.registration.getNotifications().then(list => {
        for (const n of list) n.close();
      }),
    );
  }'''
      : '';
  return 'const config = $config;\n$importBlock' +
      r"""
const scope = self.registration.scope;
const prefix = 'molecule:' + scope + ':';
const build = prefix + 'build:' + config.revision;
const images = prefix + 'images';
const files = config.assets.map(file => new URL(file, scope).href);
const fallback = new URL(config.fallback, scope).href;
self.addEventListener('install', event => event.waitUntil((async () => {
  const cache = await caches.open(build);
  await cache.addAll(files.map(url => new Request(url, {cache:'reload', credentials:'omit'})));
})()));
self.addEventListener('activate', event => event.waitUntil((async () => {
  const keys = await caches.keys();
  await Promise.all(keys.filter(k => k.startsWith(prefix+'build:') && k !== build).map(k => caches.delete(k)));
  await self.clients.claim();
})()));
self.addEventListener('message', event => {
  if (event.data?.type === 'SKIP_WAITING') event.waitUntil(self.skipWaiting());""" +
      focusClear +
      r"""
});
let writes = Promise.resolve();
async function saveImage(request, response) {
  const cache = await caches.open(images);
  await cache.put(request, response);
  const keys = await cache.keys();
  await Promise.all(keys.slice(0, Math.max(0,keys.length-config.maxImages)).map(k => cache.delete(k)));
}
self.addEventListener('fetch', event => {
  const request = event.request;
  if (request.method !== 'GET' || request.headers.has('authorization')) return;
  const url = new URL(request.url);
  if (!url.href.startsWith(scope)) return;
  const path = url.href.slice(scope.length).split('?')[0];
  if (/^(?:api|health|socket\.io)(?:\/|$)|^_/.test(path)) return;
  const navigation = request.mode === 'navigate' && !/\/[^/]+\.[^/]+$/.test(url.pathname);
  if (navigation || files.includes(url.href)) {
    const key = navigation ? fallback : url.href;
    event.respondWith(caches.open(build).then(cache => cache.match(key)).then(hit => hit || fetch(request)));
    return;
  }
  if (!config.maxImages || !config.extensions.includes(path.split('.').pop().toLowerCase())) return;
  const cached = caches.open(images).then(cache => cache.match(request));
  const live = fetch(request);
  event.waitUntil(live.then(response => {
    if (!response.ok || response.status === 206 || response.redirected ||
        (request.credentials !== 'omit' && !/\bpublic\b/i.test(response.headers.get('cache-control') || '')) ||
        /private|no-store/i.test(response.headers.get('cache-control') || '')) return;
    const copy = response.clone();
    writes = writes.catch(() => {}).then(() => saveImage(request, copy));
    return writes;
  }).catch(() => {}));
  event.respondWith(cached.then(hit => hit || live));
});
""" +
      pushBlock;
}
