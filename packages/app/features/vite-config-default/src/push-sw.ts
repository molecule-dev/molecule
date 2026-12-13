import type { Plugin } from 'vite'

/**
 * The push half of the fleet's service worker.
 *
 * The fleet builds its service worker with Workbox `generateSW` (precache +
 * runtime caching) — which ships NO `push` listener, so a delivered web-push
 * used to display nothing. Rather than switching every app to
 * `injectManifest` (a per-app SW source + build-mode change), this plain-JS
 * handler file is emitted next to the build output and pulled into the
 * generated worker via the Workbox `importScripts` option
 * (`workbox.importScripts: [PUSH_SW_FILENAME]` — see `createDefaultViteConfig`).
 * One shared source reaches every app; the generated precache worker is
 * untouched.
 *
 * The handlers understand both payload conventions used by the api senders:
 * the flat `{ title, body, href }` shape (`sports-league`'s proven fan-out
 * and the other template call-sites) and `@molecule/api-push-notifications`'
 * `NotificationPayload` (`{ title, options: { body, icon, data, ... } }`).
 * A non-JSON payload degrades to text-as-title. `notificationclick` focuses
 * an existing window (navigating it to the notification's `href` when one
 * was carried) or opens a new one.
 *
 * The source is executed with `self` as the worker global — it is written as
 * an IIFE over `self` so tests can run the identical bytes against a mock.
 *
 * @module
 */

/** Public filename the push handler is served/emitted under (origin root). */
export const PUSH_SW_FILENAME = 'push-sw.js'

/** Options for {@link createPushSwSource} and {@link moleculePushServiceWorkerPlugin}. */
export interface PushServiceWorkerOptions {
  /**
   * When `true`, suppress system notifications if any app window client is
   * currently focused or visible, and post `{ type: 'molecule:push', payload }`
   * to each focused/visible window client instead. Individual push payloads can
   * also opt in via `payload.suppressWhenFocused` or `payload.options.data.suppressWhenFocused`.
   */
  suppressWhenFocused?: boolean
}

/**
 * Generates the plain-JS source of the push service-worker extension. Kept
 * dependency-free (no Workbox imports) so it can be `importScripts`-ed into
 * the generated worker as-is and unit-tested by evaluating the same source.
 *
 * @param options - Optional push handler configuration.
 * @returns Plain-JS service-worker script source.
 */
export function createPushSwSource(options: PushServiceWorkerOptions = {}): string {
  const defaultSuppress = options.suppressWhenFocused === true ? 'true' : 'false'
  return `/**
 * molecule push service-worker extension — imported into the Workbox
 * generateSW output via importScripts (see @molecule/app-vite-config-default).
 * Displays incoming web-push payloads and focuses/opens the app on click.
 */
;(function (self) {
  'use strict'

  var DEFAULT_SUPPRESS_WHEN_FOCUSED = ${defaultSuppress}

  /**
   * Normalize the two payload conventions molecule apis send:
   *   { title, body, href }                     — flat (template fan-outs)
   *   { title, options: { body, data, ... } }   — NotificationPayload
   * Returns null when no title can be derived (nothing to show).
   */
  var normalizePushPayload = function (data) {
    if (!data) return null
    var payload = null
    try {
      payload = data.json()
    } catch (_error) {
      // Not JSON — degrade to plain text as the title.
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
    var explicitSuppress =
      payload.suppressWhenFocused !== undefined
        ? Boolean(payload.suppressWhenFocused)
        : extra.suppressWhenFocused !== undefined
          ? Boolean(extra.suppressWhenFocused)
          : DEFAULT_SUPPRESS_WHEN_FOCUSED
    options.data = extra
    return {
      title: payload.title,
      options: options,
      suppressWhenFocused: explicitSuppress,
    }
  }

  /**
   * Ensure notification click targets stay same-origin (never external
   * open-redirects, javascript:, data:, protocol-relative //host, or
   * control-character smuggling like /\\t/evil.example).
   */
  var sanitizeNotificationHref = function (raw) {
    if (typeof raw !== 'string') return '/'
    if (/[\\u0000-\\u001f\\u007f\\\\]/.test(raw)) return '/'
    var trimmed = raw.trim()
    if (!trimmed) return '/'
    var baseOrigin =
      self.location && typeof self.location.origin === 'string' && self.location.origin !== 'null'
        ? self.location.origin
        : 'https://molecule.invalid'
    try {
      var parsed = new URL(trimmed, baseOrigin)
      if (parsed.origin !== baseOrigin) return '/'
      if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return '/'
      return parsed.pathname + parsed.search + parsed.hash
    } catch (_error) {
      return '/'
    }
  }

  self.addEventListener('push', function (event) {
    var notification = normalizePushPayload(event.data)
    if (!notification) return
    if (notification.suppressWhenFocused && self.clients && typeof self.clients.matchAll === 'function') {
      event.waitUntil(
        self.clients
          .matchAll({ type: 'window', includeUncontrolled: true })
          .then(function (clients) {
            var visibleClients = (clients || []).filter(function (client) {
              return Boolean(
                client && (client.focused === true || client.visibilityState === 'visible'),
              )
            })
            if (visibleClients.length > 0) {
              for (var i = 0; i < visibleClients.length; i++) {
                var visible = visibleClients[i]
                if (typeof visible.postMessage === 'function') {
                  visible.postMessage({ type: 'molecule:push', payload: notification })
                }
              }
              return undefined
            }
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
          // Best-effort deep link; not every focused client can navigate
          // (cross-origin/uncontrolled), and focusing alone is still correct.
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
`
}

/**
 * Default plain-JS source of the push service-worker extension.
 */
export const PUSH_SW_SOURCE = createPushSwSource()

/**
 * Vite plugin that ships the push service-worker script with the app:
 *
 * - build: emits `push-sw.js` into the bundle output (before VitePWA's
 *   `closeBundle` builds the Workbox worker that `importScripts` it);
 * - dev/preview server: serves `/push-sw.js` directly (dev builds run no
 *   service worker, but the file stays inspectable and preview servers of
 *   older builds keep working).
 *
 * @param options - Optional push handler configuration (e.g. `{ suppressWhenFocused: true }`).
 * @returns The configured Vite plugin.
 */
export function moleculePushServiceWorkerPlugin(options?: PushServiceWorkerOptions): Plugin {
  const source = options ? createPushSwSource(options) : PUSH_SW_SOURCE
  const serve = (res: {
    setHeader: (name: string, value: string) => void
    end: (body: string) => void
  }): void => {
    res.setHeader('Content-Type', 'text/javascript')
    res.setHeader('Cache-Control', 'no-cache')
    res.end(source)
  }
  return {
    name: 'molecule:push-sw',
    generateBundle() {
      this.emitFile({ type: 'asset', fileName: PUSH_SW_FILENAME, source })
    },
    configureServer(server) {
      server.middlewares.use(`/${PUSH_SW_FILENAME}`, (_req, res) => serve(res))
    },
    configurePreviewServer(server) {
      server.middlewares.use(`/${PUSH_SW_FILENAME}`, (_req, res) => serve(res))
    },
  }
}
