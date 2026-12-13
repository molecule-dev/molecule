/**
 * Web Push provider implementation for molecule.dev push notifications.
 *
 * Provides push notification delivery using the Web Push protocol via the
 * web-push library. Supports VAPID authentication and batch sending.
 *
 * @see https://www.npmjs.com/package/web-push
 *
 * @module
 */

// Side-effect import: registers this bond's secret definitions so the
// runtime registry is populated even when provider.js is imported directly
// (not through the package barrel).
import { lookup } from 'node:dns/promises'
import { isIP } from 'node:net'

import './secrets.js'
import webPush from 'web-push'

import { getLogger } from '@molecule/api-bond'
import type {
  NotificationPayload,
  PushNotificationProvider,
  PushSubscription,
  SendManyResult,
  SendOptions,
  SendResult,
  VapidConfig,
} from '@molecule/api-push-notifications'

/**
 * Web Push implementation of `PushNotificationProvider`. Uses the `web-push` library
 * for VAPID-authenticated push notification delivery over the Web Push protocol.
 */
const logger = getLogger()

const isPrivateOrReservedIp = (ip: string): boolean => {
  const bare = ip.startsWith('[') && ip.endsWith(']') ? ip.slice(1, -1) : ip
  const lower = bare.toLowerCase()
  const kind = isIP(lower)
  if (kind === 4) {
    const parts = lower.split('.').map(Number)
    if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
      return true
    }
    const [a, b] = parts
    return (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 198 && (b === 18 || b === 19)) ||
      a >= 224
    )
  }
  if (kind === 6) {
    if (lower === '::' || lower === '::1') return true
    if (lower.startsWith('::ffff:')) {
      const mapped = lower.slice('::ffff:'.length)
      if (isIP(mapped) === 4) return isPrivateOrReservedIp(mapped)
      const hexParts = mapped.split(':')
      if (hexParts.length === 2) {
        const hi = Number.parseInt(hexParts[0], 16)
        const lo = Number.parseInt(hexParts[1], 16)
        if (Number.isFinite(hi) && Number.isFinite(lo)) {
          return isPrivateOrReservedIp(
            `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`,
          )
        }
      }
      return true
    }
    if (lower.startsWith('fc') || lower.startsWith('fd')) return true
    if (/^fe[89ab]/.test(lower)) return true
    if (lower.startsWith('ff')) return true
    return false
  }
  return false
}

/**
 * Verifies that a Web Push endpoint is a public HTTPS URL and does not resolve
 * to loopback, private, link-local, or cloud metadata IP addresses (SSRF guard).
 *
 * @param endpoint - Candidate push subscription endpoint URL.
 * @throws {Error} When the endpoint is not a safe public HTTPS target.
 */
export async function assertSafePushEndpoint(endpoint: string): Promise<void> {
  let parsed: URL
  try {
    parsed = new URL(endpoint)
  } catch (error) {
    throw new Error('Invalid push subscription endpoint URL.', { cause: error })
  }
  if (parsed.protocol !== 'https:') {
    throw new Error('Push subscription endpoint must use HTTPS.')
  }
  if (parsed.username || parsed.password) {
    throw new Error('Push subscription endpoint must not include credentials.')
  }
  if (parsed.port && parsed.port !== '443') {
    throw new Error('Push subscription endpoint must use the standard HTTPS port.')
  }
  const host = parsed.hostname.toLowerCase().replace(/\.$/, '')
  if (!host) {
    throw new Error('Push subscription endpoint is missing a hostname.')
  }
  const bareHost = host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host
  if (isIP(bareHost)) {
    if (isPrivateOrReservedIp(bareHost)) {
      throw new Error('Push subscription endpoint targets a private or reserved IP address.')
    }
    return
  }
  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    host.endsWith('.home.arpa') ||
    !host.includes('.')
  ) {
    throw new Error('Push subscription endpoint targets a restricted local or internal host.')
  }
  try {
    const resolved = await lookup(host, { all: true, verbatim: true })
    for (const entry of resolved) {
      if (isPrivateOrReservedIp(entry.address)) {
        throw new Error('Push subscription endpoint resolves to a private or reserved IP address.')
      }
    }
  } catch (error) {
    if (error instanceof Error && error.message.includes('private or reserved')) {
      throw error
    }
    // Unresolvable hostnames fall through to web-push so mocked tests and network errors behave normally.
  }
}

/**
 * The web-push request options for `options`. Each unset field is left out, so web-push
 * applies its own default for it (TTL four weeks, urgency normal, no topic).
 *
 * @param options - The delivery settings the caller asked for.
 * @returns web-push's options, or undefined when nothing was asked for.
 */
function webPushOptions(options?: SendOptions): webPush.RequestOptions | undefined {
  if (!options) return undefined
  const requestOptions: webPush.RequestOptions = {}
  if (options.ttl !== undefined) requestOptions.TTL = options.ttl
  if (options.urgency !== undefined) requestOptions.urgency = options.urgency
  if (options.topic !== undefined) requestOptions.topic = options.topic
  return requestOptions
}

/** Options for {@link createProvider} in `@molecule/api-push-notifications-web-push`. */
export interface WebPushProviderOptions {
  /**
   * When `true` (test-only; ignored in `NODE_ENV=production`), skips the SSRF
   * check blocking loopback/private endpoints and non-443 ports so local test
   * servers can be exercised directly.
   *
   * @defaultValue `false`
   */
  allowPrivateEndpoints?: boolean
}

/**
 * Web Push implementation of `PushNotificationProvider` using the `web-push` library.
 */
class WebPushProvider implements PushNotificationProvider {
  private configured = false
  private publicKey: string | undefined
  private readonly allowPrivateEndpoints: boolean

  constructor(options: WebPushProviderOptions = {}) {
    this.allowPrivateEndpoints = options.allowPrivateEndpoints === true
  }

  /**
   * Configures VAPID credentials for Web Push. Falls back to `VAPID_EMAIL`, `VAPID_PUBLIC_KEY`,
   * and `VAPID_PRIVATE_KEY` environment variables if no config is provided.
   *
   * Accepts the contact address with or without a `mailto:` prefix — the secrets
   * registry teaches the `mailto:you@example.com` form, so blindly prepending
   * would silently ship a malformed `mailto:mailto:…` VAPID subject that some
   * push services reject.
   *
   * @param config - Optional VAPID configuration with email, public key, and private key.
   */
  configure(config?: VapidConfig): void {
    const email = config?.email ?? process.env.VAPID_EMAIL
    const publicKey = config?.publicKey ?? process.env.VAPID_PUBLIC_KEY
    const privateKey = config?.privateKey ?? process.env.VAPID_PRIVATE_KEY

    if (email && publicKey && privateKey) {
      const subject =
        email.startsWith('mailto:') || email.startsWith('https:') ? email : `mailto:${email}`
      webPush.setVapidDetails(subject, publicKey, privateKey)
      this.configured = true
      this.publicKey = publicKey
    } else {
      const missing = [
        !email && 'VAPID_EMAIL',
        !publicKey && 'VAPID_PUBLIC_KEY',
        !privateKey && 'VAPID_PRIVATE_KEY',
      ]
        .filter(Boolean)
        .join(', ')
      logger.warn(`Push notifications disabled: missing ${missing}`)
    }
  }

  /**
   * Sends a push notification to a single subscription endpoint.
   * Auto-configures VAPID on first call if not already configured.
   * @param subscription - The browser push subscription (endpoint + keys).
   * @param payload - The notification payload (title, body, icon, etc.) serialized as JSON.
   * @param options - Optional delivery settings, sent as the TTL, Urgency and Topic headers;
   *   web-push refuses an invalid one (a negative TTL, an unknown urgency, a topic that is not
   *   URL-safe base64 of up to 32 characters) before any request leaves.
   * @returns The HTTP status code, headers, and body from the push service response.
   */
  async send(
    subscription: PushSubscription,
    payload: NotificationPayload,
    options?: SendOptions,
  ): Promise<SendResult> {
    if (!this.configured) this.configure()
    if (!this.configured) {
      throw new Error(
        'Push notifications not configured. Set VAPID_EMAIL, VAPID_PUBLIC_KEY, and VAPID_PRIVATE_KEY.',
      )
    }

    const skipEndpointGuard =
      process.env.NODE_ENV !== 'production' &&
      (this.allowPrivateEndpoints || process.env.WEB_PUSH_ALLOW_PRIVATE_ENDPOINTS === 'true')
    if (!skipEndpointGuard) {
      await assertSafePushEndpoint(subscription.endpoint)
    }

    try {
      const requestOptions = webPushOptions(options)
      const result = requestOptions
        ? await webPush.sendNotification(
            subscription as webPush.PushSubscription,
            JSON.stringify(payload),
            requestOptions,
          )
        : await webPush.sendNotification(
            subscription as webPush.PushSubscription,
            JSON.stringify(payload),
          )
      return { statusCode: result.statusCode, headers: result.headers, body: result.body }
    } catch (error) {
      logger.error('WebPush send error:', error)
      throw error
    }
  }

  /**
   * Sends a push notification to multiple subscriptions in parallel using `Promise.allSettled`.
   * @param subscriptions - An array of browser push subscriptions.
   * @param payload - The notification payload to send to all subscriptions.
   * @param options - Optional delivery settings applied to every message.
   * @returns An array of results, each containing the subscription, send result (if successful), and error (if failed).
   */
  async sendMany(
    subscriptions: PushSubscription[],
    payload: NotificationPayload,
    options?: SendOptions,
  ): Promise<SendManyResult[]> {
    const results = await Promise.allSettled(
      subscriptions.map((sub) => this.send(sub, payload, options)),
    )

    return results.map((result, i) => ({
      subscription: subscriptions[i],
      result: result.status === 'fulfilled' ? result.value : undefined,
      error: result.status === 'rejected' ? result.reason : undefined,
    }))
  }

  /**
   * Generates a new VAPID key pair for Web Push authentication.
   * @returns An object with `publicKey` and `privateKey` as URL-safe base64 strings.
   */
  generateVapidKeys(): { publicKey: string; privateKey: string } {
    return webPush.generateVAPIDKeys()
  }

  /**
   * Returns the VAPID public key clients need to create push subscriptions.
   * Prefers the key passed to `configure()` (env-only lookup here broke every
   * app that configured with an explicit `VapidConfig` — the subscribe route
   * served `undefined` while sends worked), falling back to the
   * `VAPID_PUBLIC_KEY` environment variable.
   * @returns The VAPID public key string, or `undefined` if not configured.
   */
  getPublicKey(): string | undefined {
    return this.publicKey ?? process.env.VAPID_PUBLIC_KEY
  }
}

/**
 * Creates a new `WebPushProvider` instance. VAPID credentials are configured lazily on first send.
 * @returns A `PushNotificationProvider` backed by the `web-push` library.
 */
export function createProvider(options?: WebPushProviderOptions): PushNotificationProvider {
  return new WebPushProvider(options)
}

let _instance: PushNotificationProvider | undefined

/**
 * Lazily-initialized push notification provider using the `web-push` library.
 * Created on first property access via a `Proxy` so no work is done at import time.
 *
 * The `set` trap is REQUIRED, not defensive: methods reached through the proxy
 * run with `this` bound to the proxy, so an instance-state write like
 * `this.configured = true` would otherwise land on the dummy `{}` target while
 * every read passes through to the real instance — `configure()` could then
 * never take effect and every send would throw "not configured".
 */
export const provider: PushNotificationProvider = new Proxy({} as PushNotificationProvider, {
  get(_, prop, receiver) {
    if (!_instance) _instance = createProvider()
    return Reflect.get(_instance, prop, receiver)
  },
  set(_, prop, value) {
    if (!_instance) _instance = createProvider()
    return Reflect.set(_instance, prop, value)
  },
})
