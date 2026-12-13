import 'dart:convert';

import 'package:flutter_test/flutter_test.dart';
import 'package:molecule_providers/molecule_providers.dart';

void main() {
  test('Worker configuration serializes literal revisions and deduplicates scoped public assets', () {
    final source = buildServiceWorker(
      revision: '1";\n',
      assets: ['index.html', 'main.dart.js', 'main.dart.js'],
      maxImages: 2,
      imageExtensions: ['PNG'],
    );
    final config = jsonDecode(
      source
          .split('\n')
          .first
          .substring('const config = '.length)
          .replaceFirst(RegExp(r';$'), ''),
    );
    expect(config['revision'], '1";\n');
    expect(config['assets'], ['index.html', 'main.dart.js']);
    expect(config['extensions'], ['png']);
    expect(config['maxImages'], 2);
  });
  test(
    'Worker rejects URLs outside its scope, API precaching and invalid limits',
    () {
      for (final path in [
        '../main.js',
        'https://example.com/index.html',
        '//example.org/file',
        '/api/users',
        'api/users',
        '%2e%2e/private',
        'a\\b',
      ]) {
        expect(
          () => buildServiceWorker(revision: '1', assets: [path]),
          throwsArgumentError,
          reason: path,
        );
      }
      expect(
        () => buildServiceWorker(revision: '1', assets: [], maxImages: -1),
        throwsRangeError,
      );
    },
  );

  test('Service worker resolves base-aware navigation fallback, wires push/importScripts, and normalizes push payloads safely', () {
    expect(
      resolveServiceWorkerNavigationFallback('https://example.org/app/'),
      '/app/index.html',
    );
    expect(
      resolveServiceWorkerNavigationFallback('https://example.org/'),
      '/index.html',
    );
    expect(resolveServiceWorkerNavigationFallback(null), '/index.html');
    expect(resolveServiceWorkerNavigationFallback('not a url'), '/index.html');

    final withPush = buildServiceWorker(
      revision: 'v2',
      assets: ['index.html'],
      pushNotifications: true,
      importScripts: ['push-sw.js'],
    );
    expect(withPush, contains('importScripts("push-sw.js");'));
    expect(withPush, contains("event.data?.type === 'WINDOW_FOCUSED'"));
    expect(withPush, contains("self.addEventListener('push'"));
    expect(withPush, contains("self.addEventListener('notificationclick'"));
    expect(withPush, contains(r'api|health|socket\.io'));

    expect(
      () => buildServiceWorker(
        revision: 'v2',
        assets: [],
        importScripts: ['https://evil.example/sw.js'],
      ),
      throwsArgumentError,
    );

    // Push payload normalization & href sanitization.
    final flat = normalizePushPayload({
      'title': 'New comment',
      'body': 'Alice replied',
      'href': '/posts/42',
      'suppressWhenFocused': true,
    });
    expect(flat?.title, 'New comment');
    expect(flat?.options['body'], 'Alice replied');
    expect((flat?.options['data'] as Map)['href'], '/posts/42');
    expect(flat?.suppressWhenFocused, isTrue);

    final nested = normalizePushPayload(
      jsonEncode({
        'title': 'Deploy ready',
        'options': {
          'body': 'v2.1 live',
          'data': {'href': 'https://app.example.com/deploys'},
        },
      }),
    );
    expect(nested?.title, 'Deploy ready');
    expect(nested?.options['body'], 'v2.1 live');
    expect(nested?.suppressWhenFocused, isFalse);

    final plainText = normalizePushPayload('Plain text alert');
    expect(plainText?.title, 'Plain text alert');
    expect(normalizePushPayload({'body': 'no title'}), isNull);

    expect(sanitizeNotificationHref('/inbox/12?tab=all'), '/inbox/12?tab=all');
    expect(
      sanitizeNotificationHref('https://example.com/ok'),
      'https://example.com/ok',
    );
    expect(sanitizeNotificationHref('javascript:alert(1)'), '/');
    expect(sanitizeNotificationHref('data:text/html,hi'), '/');
    expect(sanitizeNotificationHref('//evil.example/path'), '/');
    expect(sanitizeNotificationHref(r'/\evil.example/path'), '/');
    expect(sanitizeNotificationHref(null), '/');

    // Workbox template parity.
    final workbox = generateWorkboxServiceWorkerTemplate(
      pushNotifications: true,
      maxImageCacheEntries: 25,
      imageCacheExtensions: ['webp', 'avif'],
    );
    expect(workbox, contains('clientsClaim()'));
    expect(workbox, contains('maxEntries: 25'));
    expect(workbox, contains('png|webp|avif'));
    expect(workbox, contains("case 'WINDOW_FOCUSED':"));
    expect(workbox, contains("self.addEventListener('push'"));
  });
}
