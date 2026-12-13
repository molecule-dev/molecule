import 'dart:convert';

/// Public filename the push service-worker extension is served/emitted under.
const String pushServiceWorkerFilename = 'push-sw.js';

/// Plain-JS source of the web-push service-worker extension.
///
/// Mirrors `@molecule/app-vite-config-default`'s `PUSH_SW_SOURCE` byte-for-byte
/// in behavior: handles both flat `{ title, body, href }` payloads and
/// `{ title, options: { body, icon, data, ... } }` `NotificationPayload`
/// envelopes, falls back to plain-text title, supports `suppressWhenFocused`,
/// sanitizes notification click hrefs, and focuses/navigates or opens a window
/// on `notificationclick`.
const String pushServiceWorkerSource = r'''/**
 * molecule push service-worker extension -- imported into the generated worker
 * via importScripts or inlined into the service worker.
 * Displays incoming web-push payloads and focuses/opens the app on click.
 */
;(function (self) {
  'use strict'

  /**
   * Normalize the two payload conventions molecule apis send:
   *   { title, body, href }                     -- flat (template fan-outs)
   *   { title, options: { body, data, ... } }   -- NotificationPayload
   * Returns null when no title can be derived (nothing to show).
   */
  var normalizePushPayload = function (data) {
    if (!data) return null
    var payload = null
    try {
      payload = data.json()
    } catch (_error) {
      // Not JSON -- degrade to plain text as the title.
      var text = ''
      try {
        text = data.text()
      } catch (_error2) {
        text = ''
      }
      payload = text ? { title: text } : null
    }
    if (!payload || !payload.title) return null

    var options = Object.assign({}, payload.options || {})
    if (options.body === undefined && typeof payload.body === 'string') {
      options.body = payload.body
    }
    var extra = Object.assign({}, options.data || {})
    if (extra.href === undefined && typeof payload.href === 'string') {
      extra.href = payload.href
    }
    var suppressWhenFocused = Boolean(
      payload.suppressWhenFocused === true || extra.suppressWhenFocused === true,
    )
    options.data = extra
    return {
      title: payload.title,
      options: options,
      suppressWhenFocused: suppressWhenFocused,
    }
  }

  /**
   * Ensure notification click targets are safe relative paths or http(s) URLs
   * (never javascript:, data:, or protocol-relative //host URLs).
   */
  var sanitizeNotificationHref = function (raw) {
    if (typeof raw !== 'string') return '/'
    var trimmed = raw.trim()
    if (!trimmed) return '/'
    if (trimmed.charAt(0) === '/' && trimmed.charAt(1) !== '/' && trimmed.charAt(1) !== '\\') {
      return trimmed
    }
    if (/^https?:\/\//i.test(trimmed)) return trimmed
    return '/'
  }

  self.addEventListener('push', function (event) {
    var notification = normalizePushPayload(event.data)
    if (!notification) return
    if (notification.suppressWhenFocused && self.clients && typeof self.clients.matchAll === 'function') {
      event.waitUntil(
        self.clients
          .matchAll({ type: 'window', includeUncontrolled: true })
          .then(function (clients) {
            var hasVisible = (clients || []).some(function (client) {
              return Boolean(
                client && (client.focused === true || client.visibilityState === 'visible'),
              )
            })
            if (hasVisible) return undefined
            return self.registration.showNotification(notification.title, notification.options)
          }),
      )
      return
    }
    event.waitUntil(
      self.registration.showNotification(notification.title, notification.options),
    )
  })

  self.addEventListener('notificationclick', function (event) {
    event.notification.close()
    var data = event.notification.data || {}
    var href = sanitizeNotificationHref(data.href)
    event.waitUntil(
      self.clients
        .matchAll({ type: 'window', includeUncontrolled: true })
        .then(function (clients) {
          var client = clients && clients.length > 0 ? clients[0] : null
          if (!client) {
            return self.clients.openWindow(href)
          }
          var focused = client.focus()
          if (href !== '/' && typeof client.navigate === 'function') {
            return Promise.resolve(focused)
              .then(function () {
                return client.navigate(href)
              })
              .catch(function (_error) {
                return client
              })
          }
          return focused
        }),
    )
  })
})(self)
''';

/// Normalized web-push notification payload matching [pushServiceWorkerSource].
class NormalizedPushPayload {
  const NormalizedPushPayload({
    required this.title,
    required this.options,
    required this.suppressWhenFocused,
  });

  final String title;
  final Map<String, dynamic> options;
  final bool suppressWhenFocused;
}

/// Normalizes a push notification payload in Dart using the exact rules of
/// [pushServiceWorkerSource]. Accepts a decoded map, JSON string, or plain text.
NormalizedPushPayload? normalizePushPayload(Object? raw) {
  if (raw == null) return null;
  Map<String, dynamic>? payload;
  if (raw is Map) {
    payload = raw.map((k, v) => MapEntry('$k', v));
  } else if (raw is String) {
    try {
      final decoded = jsonDecode(raw);
      if (decoded is Map) {
        payload = decoded.map((k, v) => MapEntry('$k', v));
      } else if (raw.isNotEmpty) {
        payload = {'title': raw};
      }
    } catch (_) {
      if (raw.isNotEmpty) payload = {'title': raw};
    }
  }
  if (payload == null) return null;
  final title = payload['title'];
  if (title is! String || title.isEmpty) return null;

  final rawOptions = payload['options'];
  final options = rawOptions is Map
      ? rawOptions.map((k, v) => MapEntry('$k', v))
      : <String, dynamic>{};
  if (!options.containsKey('body') && payload['body'] is String) {
    options['body'] = payload['body'];
  }
  final rawData = options['data'];
  final extra = rawData is Map
      ? rawData.map((k, v) => MapEntry('$k', v))
      : <String, dynamic>{};
  if (!extra.containsKey('href') && payload['href'] is String) {
    extra['href'] = payload['href'];
  }
  final suppressWhenFocused =
      payload['suppressWhenFocused'] == true ||
      extra['suppressWhenFocused'] == true;
  options['data'] = extra;
  return NormalizedPushPayload(
    title: title,
    options: options,
    suppressWhenFocused: suppressWhenFocused,
  );
}

/// Ensures notification click targets are safe relative paths or `http(s)://`
/// URLs (rejecting `javascript:`, `data:`, `//host`, and `/\host`).
String sanitizeNotificationHref(Object? raw) {
  if (raw is! String) return '/';
  final trimmed = raw.trim();
  if (trimmed.isEmpty) return '/';
  if (trimmed.startsWith('/') &&
      !trimmed.startsWith('//') &&
      !trimmed.startsWith(r'/\')) {
    return trimmed;
  }
  if (RegExp(r'^https?://', caseSensitive: false).hasMatch(trimmed)) {
    return trimmed;
  }
  return '/';
}

/// Generates a Workbox TypeScript service worker source file matching
/// `@molecule/app-version`'s `generateServiceWorkerTemplate`.
String generateWorkboxServiceWorkerTemplate({
  bool pushNotifications = false,
  int maxImageCacheEntries = 50,
  List<String> imageCacheExtensions = const [],
}) {
  if (maxImageCacheEntries < 0) {
    throw RangeError.value(maxImageCacheEntries, 'maxImageCacheEntries');
  }
  for (final ext in imageCacheExtensions) {
    if (!RegExp(r'^[a-zA-Z0-9]+$').hasMatch(ext)) {
      throw ArgumentError.value(
        imageCacheExtensions,
        'imageCacheExtensions',
        'Invalid extension: $ext',
      );
    }
  }

  final allImageExts = ['png', ...imageCacheExtensions];
  final imageMatch = allImageExts.length == 1
      ? "url.pathname.endsWith('.${allImageExts.first}')"
      : r'(/\.(?:' + allImageExts.join('|') + r')$/).test(url.pathname)';

  final buffer = StringBuffer()
    ..write('''/// <reference lib="webworker" />
/* eslint-disable no-restricted-globals */

import { clientsClaim } from 'workbox-core'
import { ExpirationPlugin } from 'workbox-expiration'
import { precacheAndRoute, createHandlerBoundToURL } from 'workbox-precaching'
import { registerRoute } from 'workbox-routing'
import { StaleWhileRevalidate } from 'workbox-strategies'

declare const self: ServiceWorkerGlobalScope

clientsClaim()

// Precache all assets generated by the build process.
precacheAndRoute(self.__WB_MANIFEST)

// App Shell-style routing: fulfill navigation requests with index.html.
const fileExtensionRegexp = new RegExp('/[^/?]+\\\\.[^/]+\$')
registerRoute(
  ({ request, url }: { request: Request; url: URL }) => {
    if (request.mode !== 'navigate') return false
    if (url.pathname.startsWith('/_')) return false
    if (url.pathname.match(fileExtensionRegexp)) return false
    return true
  },
  createHandlerBoundToURL('/index.html'),
)

// Cache images with a StaleWhileRevalidate strategy.
registerRoute(
  ({ url }) => url.origin === self.location.origin && $imageMatch,
  new StaleWhileRevalidate({
    cacheName: 'images',
    plugins: [new ExpirationPlugin({ maxEntries: $maxImageCacheEntries })],
  }),
)''');

  if (pushNotifications) {
    buffer.write('''


const showNotification = async (notification: {
  title: string
  options: NotificationOptions
}) => {
  return self.registration.showNotification(
    notification.title,
    notification.options,
  )
}

const removeNotifications = async () => {
  const notifications = await self.registration.getNotifications()
  for (const notification of notifications) {
    notification.close()
  }
}

const focusWindow = async () => {
  const allClients = await self.clients.matchAll({ type: 'window' })
  if (allClients.length > 0) {
    allClients[0].focus()
  } else {
    const client = await self.clients.openWindow('/')
    client?.focus()
  }
}

self.onnotificationclick = (event: NotificationEvent) => {
  event.notification.close()
  event.waitUntil(focusWindow())
}

self.addEventListener('push', (event) => {
  try {
    const data = event.data?.json()
    const { title, ...options } = data
    if (title) {
      event.waitUntil(showNotification({ title, options }))
    }
  } catch (error) {
    console.error('Push notification error:', error)
  }
})''');
  }

  final focusHandler = pushNotifications
      ? "\n    case 'WINDOW_FOCUSED':\n      return event.waitUntil(removeNotifications())"
      : '';
  buffer.write('''


// Listen for messages from the application.
self.addEventListener('message', (event) => {
  switch (event.data?.type) {
    case 'SKIP_WAITING':
      return event.waitUntil(self.skipWaiting())$focusHandler
    default:
      return
  }
})
''');

  return buffer.toString();
}
