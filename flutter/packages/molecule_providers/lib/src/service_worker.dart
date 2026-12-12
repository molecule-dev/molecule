import 'dart:convert';

/// Build a scoped browser worker for public Flutter web assets. Change the
/// revision whenever any file changes. Private API responses bypass caches.
String buildServiceWorker({
  required String revision,
  required Iterable<String> assets,
  String navigationFallback = 'index.html',
  List<String> imageExtensions = const [
    'png',
    'jpg',
    'jpeg',
    'webp',
    'avif',
    'gif',
    'svg',
    'ico',
  ],
  int maxImages = 50,
}) {
  if (revision.isEmpty) throw ArgumentError.value(revision, 'revision');
  if (maxImages < 0) throw RangeError.value(maxImages);
  if (imageExtensions.any((ext) => !RegExp(r'^[a-zA-Z0-9]+$').hasMatch(ext)))
    throw ArgumentError.value(imageExtensions);
  final files = {navigationFallback, ...assets};
  for (final file in files) {
    final uri = Uri.parse(file);
    if (file.isEmpty ||
        uri.hasScheme ||
        uri.hasAuthority ||
        uri.hasFragment ||
        file.startsWith('/') ||
        file.contains('\\') ||
        uri.pathSegments.contains('..') ||
        uri.pathSegments.firstOrNull == 'api')
      throw ArgumentError.value(
        file,
        'assets',
        'Expected a public, scope-relative asset',
      );
  }
  final config = jsonEncode({
    'revision': revision,
    'assets': files.toList(),
    'fallback': navigationFallback,
    'extensions': imageExtensions.map((ext) => ext.toLowerCase()).toList(),
    'maxImages': maxImages,
  });
  return 'const config = $config;\n' +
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
  if (event.data?.type === 'SKIP_WAITING') event.waitUntil(self.skipWaiting());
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
  if (/^(api(?:\/|$)|_)/.test(path)) return;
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
""";
}
