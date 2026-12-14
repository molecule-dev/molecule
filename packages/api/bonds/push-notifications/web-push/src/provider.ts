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
import { Resolver } from 'node:dns/promises'
import type { IncomingHttpHeaders } from 'node:http'
import { request as httpsRequest } from 'node:https'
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

const MAX_ENDPOINT_LENGTH = 2048
/** Hard cap on response bytes accepted from any Web Push service (16 KiB). */
const MAX_PUSH_RESPONSE_BYTES = 16 * 1024
/** Hard timeout on c-ares DNS resolution for Web Push endpoints (5 seconds). */
const PUSH_DNS_TIMEOUT_MS = 5_000
/** Hard timeout on any single Web Push HTTPS request (10 seconds). */
const PUSH_REQUEST_TIMEOUT_MS = 10_000
/** Maximum concurrent outbound Web Push sockets during `sendMany`. */
const PUSH_SEND_CONCURRENCY = 10
const DNS_NO_RECORD_CODES = new Set(['ENODATA', 'ENOTFOUND', 'NODATA', 'NOTFOUND'])

/**
 * Returns `true` when an IPv4 address belongs to a loopback, private, link-local,
 * CGNAT, documentation, benchmark, multicast, or reserved range.
 *
 * @param ip - IPv4 address string.
 * @returns Whether the address must be rejected for outbound Web Push.
 */
function isPrivateOrReservedIpv4(ip: string): boolean {
  const parts = ip.split('.').map(Number)
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return true
  }
  const [a, b, c] = parts
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 0 && (c === 0 || c === 2)) ||
    (a === 192 && b === 168) ||
    (a === 198 && (b === 18 || b === 19)) ||
    (a === 198 && b === 51 && c === 100) ||
    (a === 203 && b === 0 && c === 113) ||
    a >= 224
  )
}

/**
 * Parses an IPv6 literal (including `::` compression and trailing embedded IPv4)
 * into eight 16-bit numeric groups.
 *
 * @param raw - Raw IPv6 string.
 * @returns Eight 16-bit groups, or `null` when malformed.
 */
function parseIpv6Groups(raw: string): number[] | null {
  const clean = raw.replace(/%.*$/, '').toLowerCase()
  const halves = clean.split('::')
  if (halves.length > 2) return null
  const expandSide = (side: string): number[] | null => {
    if (!side) return []
    const tokens = side.split(':')
    const out: number[] = []
    for (let i = 0; i < tokens.length; i += 1) {
      const token = tokens[i] ?? ''
      if (token.includes('.')) {
        if (i !== tokens.length - 1) return null
        const octets = token.split('.').map(Number)
        if (octets.length !== 4 || octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
          return null
        }
        out.push((octets[0] << 8) | octets[1])
        out.push((octets[2] << 8) | octets[3])
      } else {
        if (!/^[0-9a-f]{1,4}$/.test(token)) return null
        out.push(Number.parseInt(token, 16))
      }
    }
    return out
  }
  const left = expandSide(halves[0] ?? '')
  const right = halves.length === 2 ? expandSide(halves[1] ?? '') : []
  if (!left || !right) return null
  if (halves.length === 1) return left.length === 8 ? left : null
  const missing = 8 - left.length - right.length
  if (missing < 0) return null
  return [...left, ...Array<number>(missing).fill(0), ...right]
}

/**
 * Formats the low 32 bits of an IPv6 address (groups 6 and 7) as dotted IPv4.
 *
 * @param g6 - Seventh 16-bit IPv6 group.
 * @param g7 - Eighth 16-bit IPv6 group.
 * @returns Dotted IPv4 address string.
 */
function ipv4FromLowGroups(g6: number, g7: number): string {
  return `${(g6 >> 8) & 0xff}.${g6 & 0xff}.${(g7 >> 8) & 0xff}.${g7 & 0xff}`
}

const isPrivateOrReservedIp = (ip: string): boolean => {
  const bare = (ip.startsWith('[') && ip.endsWith(']') ? ip.slice(1, -1) : ip).replace(/%.*$/, '')
  const lower = bare.toLowerCase()
  const kind = isIP(lower)
  if (kind === 4) {
    return isPrivateOrReservedIpv4(lower)
  }
  if (kind === 6) {
    const groups = parseIpv6Groups(lower)
    if (!groups || groups.length !== 8) return true
    const [g0, g1, g2, g3, g4, g5, g6, g7] = groups
    const allZeroPrefix = g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0
    // ::/128 (unspecified) and ::1/128 (loopback)
    if (allZeroPrefix && g5 === 0 && g6 === 0 && (g7 === 0 || g7 === 1)) return true
    // ::ffff:0:0/96 (IPv4-mapped IPv6)
    if (allZeroPrefix && g5 === 0xffff) return isPrivateOrReservedIpv4(ipv4FromLowGroups(g6, g7))
    // ::ffff:0:0:0/96 (SIIT IPv4-translated IPv6, RFC 2765)
    if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0xffff && g5 === 0) {
      return isPrivateOrReservedIpv4(ipv4FromLowGroups(g6, g7))
    }
    // ::/96 (deprecated IPv4-compatible IPv6)
    if (allZeroPrefix && g5 === 0) return isPrivateOrReservedIpv4(ipv4FromLowGroups(g6, g7))
    // 64:ff9b::/96 and 64:ff9b:1::/48 (NAT64)
    if (g0 === 0x0064 && g1 === 0xff9b) {
      if (g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) {
        return isPrivateOrReservedIpv4(ipv4FromLowGroups(g6, g7))
      }
      if (g2 === 1) return true
    }
    // 100::/64 (discard)
    if (g0 === 0x0100 && g1 === 0 && g2 === 0 && g3 === 0) return true
    // 2001::/32 (Teredo), 2001:2::/48 (benchmark), 2001:10::/28 & 2001:20::/28 (ORCHID), 2001:db8::/32 (docs)
    if (g0 === 0x2001 && g1 === 0) return true
    if (g0 === 0x2001 && g1 === 2 && g2 === 0) return true
    if (g0 === 0x2001 && ((g1 & 0xfff0) === 0x0010 || (g1 & 0xfff0) === 0x0020)) return true
    if (g0 === 0x2001 && g1 === 0x0db8) return true
    // 2002::/16 (6to4, RFC 3056)
    if (g0 === 0x2002) return true
    // fc00::/7 (ULA)
    if ((g0 & 0xfe00) === 0xfc00) return true
    // fe80::/10 (link-local) and fec0::/10 (site-local)
    if ((g0 & 0xffc0) === 0xfe80 || (g0 & 0xffc0) === 0xfec0) return true
    // ff00::/8 (multicast)
    if ((g0 & 0xff00) === 0xff00) return true
    return false
  }
  return false
}

/**
 * Returns `true` when a DNS error represents an empty/missing record set rather than a resolver failure.
 *
 * @param error - Unknown error thrown by `dns.Resolver`.
 * @returns Whether the error code is an expected no-record response.
 */
function isNoRecordDnsError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null || !('code' in error)) return false
  return typeof error.code === 'string' && DNS_NO_RECORD_CODES.has(error.code)
}

/**
 * Resolves A and AAAA records via c-ares under a hard wall-clock deadline that
 * cancels pending queries on timeout without saturating the libuv threadpool.
 *
 * @param hostname - Hostname to resolve.
 * @param timeoutMs - Maximum resolution duration in milliseconds.
 * @returns Resolved IP addresses with address families.
 */
async function resolveWithCares(
  hostname: string,
  timeoutMs = PUSH_DNS_TIMEOUT_MS,
): Promise<Array<{ address: string; family: 4 | 6 }>> {
  const resolver = new Resolver({ timeout: Math.min(timeoutMs, 2_500), tries: 2 })
  let timer: NodeJS.Timeout | undefined

  const resolveFamily = async (
    family: 4 | 6,
  ): Promise<Array<{ address: string; family: 4 | 6 }>> => {
    try {
      const records =
        family === 4 ? await resolver.resolve4(hostname) : await resolver.resolve6(hostname)
      return records.map((address) => ({ address, family }))
    } catch (error) {
      if (isNoRecordDnsError(error)) return []
      throw error
    }
  }

  const lookupPromise = Promise.allSettled([resolveFamily(4), resolveFamily(6)]).then(
    ([v4, v6]) => {
      const out: Array<{ address: string; family: 4 | 6 }> = []
      if (v4.status === 'fulfilled') out.push(...v4.value)
      if (v6.status === 'fulfilled') out.push(...v6.value)
      if (out.length > 0) return out
      if (v4.status === 'rejected') throw v4.reason
      if (v6.status === 'rejected') throw v6.reason
      return out
    },
  )
  lookupPromise.catch((_error) => {
    // Rejection is surfaced through Promise.race below; ignore late cancellation after timeout.
  })

  const timeoutPromise = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      try {
        resolver.cancel()
      } catch (_error) {
        // Best-effort cancellation of pending c-ares queries.
      }
      reject(new Error(`Push subscription DNS resolution timed out after ${timeoutMs}ms.`))
    }, timeoutMs)
    timer.unref()
  })

  try {
    return await Promise.race([lookupPromise, timeoutPromise])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

interface ResolvedPushTarget {
  parsedUrl: URL
  ip: string
  family: 4 | 6
}

/**
 * Parses and validates the syntactic constraints (HTTPS, no credentials, port 443, non-empty host)
 * of a candidate Web Push endpoint URL.
 *
 * @param endpoint - Raw push subscription endpoint URL.
 * @param skipEndpointGuard - Whether non-production test mode permits non-443 ports.
 * @returns Parsed URL, normalized host, and bracket-stripped host literal.
 */
function parseEndpointUrl(
  endpoint: string,
  skipEndpointGuard: boolean,
): { parsed: URL; host: string; bareHost: string } {
  if (
    typeof endpoint !== 'string' ||
    endpoint.length === 0 ||
    endpoint.length > MAX_ENDPOINT_LENGTH
  ) {
    throw new Error('Invalid push subscription endpoint URL.')
  }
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
  if (!skipEndpointGuard && parsed.port && parsed.port !== '443') {
    throw new Error('Push subscription endpoint must use the standard HTTPS port.')
  }
  const host = parsed.hostname.toLowerCase().replace(/\.$/, '')
  if (!host) {
    throw new Error('Push subscription endpoint is missing a hostname.')
  }
  const bareHost = host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host
  return { parsed, host, bareHost }
}

/**
 * Resolves and validates a push endpoint in a single c-ares lookup, verifying every
 * returned IP against private/reserved ranges and returning the pinned IP to dial.
 *
 * @param endpoint - Candidate push subscription endpoint URL.
 * @param skipEndpointGuard - Whether non-production test mode bypasses private IP checks.
 * @returns Validated target URL paired with a pinned IP address and address family.
 */
async function resolvePushTarget(
  endpoint: string,
  skipEndpointGuard: boolean,
): Promise<ResolvedPushTarget> {
  const { parsed, host, bareHost } = parseEndpointUrl(endpoint, skipEndpointGuard)
  const ipKind = isIP(bareHost)
  if (ipKind === 4 || ipKind === 6) {
    if (!skipEndpointGuard && isPrivateOrReservedIp(bareHost)) {
      throw new Error('Push subscription endpoint targets a private or reserved IP address.')
    }
    return { parsedUrl: parsed, ip: bareHost, family: ipKind }
  }
  if (
    !skipEndpointGuard &&
    (host === 'localhost' ||
      host.endsWith('.localhost') ||
      host.endsWith('.local') ||
      host.endsWith('.internal') ||
      host.endsWith('.home.arpa') ||
      !host.includes('.'))
  ) {
    throw new Error('Push subscription endpoint targets a restricted local or internal host.')
  }
  const resolved = await resolveWithCares(host)
  if (resolved.length === 0) {
    throw new Error('Push subscription endpoint could not be resolved.')
  }
  if (!skipEndpointGuard) {
    for (const entry of resolved) {
      if (isPrivateOrReservedIp(entry.address)) {
        throw new Error('Push subscription endpoint resolves to a private or reserved IP address.')
      }
    }
  }
  const primary = resolved[0]
  return { parsedUrl: parsed, ip: primary.address, family: primary.family }
}

/**
 * Normalizes Node `IncomingHttpHeaders` into a plain `Record<string, string>`.
 *
 * @param headers - Raw HTTP response headers.
 * @returns Flattened string header map.
 */
function normalizeHeaders(headers: IncomingHttpHeaders): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [key, value] of Object.entries(headers)) {
    if (typeof value === 'string') out[key] = value
    else if (Array.isArray(value)) out[key] = value.join(', ')
  }
  return out
}

/**
 * HTTP error carrying `statusCode`, `headers`, `body`, and `endpoint` matching `web-push`'s
 * `WebPushError` shape so callers can prune expired (404/410) subscriptions.
 */
class PinnedWebPushError extends Error {
  readonly statusCode: number
  readonly headers: Record<string, string>
  readonly body: string
  readonly endpoint: string

  constructor(
    message: string,
    statusCode: number,
    headers: Record<string, string>,
    body: string,
    endpoint: string,
  ) {
    super(message)
    this.name = 'WebPushError'
    this.statusCode = statusCode
    this.headers = headers
    this.body = body
    this.endpoint = endpoint
  }
}

/**
 * Sends a pre-encrypted Web Push request directly to the validated pinned IP address without
 * a second DNS lookup, enforcing request timeouts, a 16 KiB response cap, and no redirects.
 *
 * @param target - Resolved and validated push endpoint target.
 * @param requestDetails - Encrypted request headers and body from `webPush.generateRequestDetails`.
 * @returns The push service response on 2xx status.
 */
function sendPinnedRequest(
  target: ResolvedPushTarget,
  requestDetails: webPush.RequestDetails,
): Promise<SendResult> {
  const rawHostname = target.parsedUrl.hostname.replace(/^\[|\]$/g, '')
  const servername = isIP(rawHostname) === 0 ? rawHostname : undefined
  const port = target.parsedUrl.port ? Number(target.parsedUrl.port) : 443

  return new Promise<SendResult>((resolve, reject) => {
    let settled = false
    const finish = (
      outcome: { ok: true; value: SendResult } | { ok: false; error: Error },
    ): void => {
      if (settled) return
      settled = true
      clearTimeout(deadline)
      if (outcome.ok) resolve(outcome.value)
      else reject(outcome.error)
    }

    const req = httpsRequest(
      {
        protocol: 'https:',
        host: target.ip,
        family: target.family,
        port,
        path: `${target.parsedUrl.pathname}${target.parsedUrl.search}`,
        method: requestDetails.method,
        servername,
        headers: {
          ...requestDetails.headers,
          Host: target.parsedUrl.host,
        },
        agent: false,
        timeout: PUSH_REQUEST_TIMEOUT_MS,
        lookup: (_host, opts, cb) => {
          if (typeof opts === 'object' && opts !== null && 'all' in opts && opts.all) {
            ;(cb as (err: null, addresses: Array<{ address: string; family: number }>) => void)(
              null,
              [{ address: target.ip, family: target.family }],
            )
          } else {
            ;(cb as (err: null, address: string, family: number) => void)(
              null,
              target.ip,
              target.family,
            )
          }
        },
      },
      (res) => {
        const chunks: Buffer[] = []
        let receivedBytes = 0

        res.on('data', (chunk: Buffer | string) => {
          if (settled) return
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
          receivedBytes += buf.length
          if (receivedBytes > MAX_PUSH_RESPONSE_BYTES) {
            const err = new Error(
              `Push service response exceeded ${MAX_PUSH_RESPONSE_BYTES} bytes.`,
            )
            res.destroy(err)
            req.destroy(err)
            finish({ ok: false, error: err })
            return
          }
          chunks.push(buf)
        })

        res.on('error', (error: Error) => {
          finish({ ok: false, error })
        })

        res.on('end', () => {
          if (settled) return
          const statusCode = res.statusCode ?? 0
          const headers = normalizeHeaders(res.headers)
          const body = Buffer.concat(chunks).toString('utf8')
          if (statusCode < 200 || statusCode > 299) {
            finish({
              ok: false,
              error: new PinnedWebPushError(
                `Received unexpected response code ${statusCode}`,
                statusCode,
                headers,
                body,
                requestDetails.endpoint,
              ),
            })
            return
          }
          finish({ ok: true, value: { statusCode, headers, body } })
        })
      },
    )

    const deadline = setTimeout(() => {
      const err = new Error(`Push request timed out after ${PUSH_REQUEST_TIMEOUT_MS}ms.`)
      req.destroy(err)
      finish({ ok: false, error: err })
    }, PUSH_REQUEST_TIMEOUT_MS)
    deadline.unref()

    req.on('timeout', () => {
      const err = new Error(`Push socket timed out after ${PUSH_REQUEST_TIMEOUT_MS}ms.`)
      req.destroy(err)
      finish({ ok: false, error: err })
    })

    req.on('error', (error: Error) => {
      finish({ ok: false, error })
    })

    if (requestDetails.body) {
      req.write(requestDetails.body)
    }
    req.end()
  })
}

/**
 * Verifies that a Web Push endpoint is a public HTTPS URL and does not resolve
 * to loopback, private, link-local, or cloud metadata IP addresses (SSRF guard).
 *
 * @param endpoint - Candidate push subscription endpoint URL.
 * @throws {Error} When the endpoint is not a safe public HTTPS target.
 */
export async function assertSafePushEndpoint(endpoint: string): Promise<void> {
  const { host, bareHost } = parseEndpointUrl(endpoint, false)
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
    const resolved = await resolveWithCares(host)
    for (const entry of resolved) {
      if (isPrivateOrReservedIp(entry.address)) {
        throw new Error('Push subscription endpoint resolves to a private or reserved IP address.')
      }
    }
  } catch (error) {
    if (
      error instanceof Error &&
      (error.message.includes('private or reserved') || error.message.includes('timed out'))
    ) {
      throw error
    }
    // Unresolvable hostnames fall through so mocked unit tests and network errors behave normally.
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
  private vapidDetails: { subject: string; publicKey: string; privateKey: string } | undefined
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
      this.vapidDetails = { subject, publicKey, privateKey }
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

    try {
      const requestOptions = webPushOptions(options)
      if (typeof webPush.generateRequestDetails === 'function') {
        const target = await resolvePushTarget(subscription.endpoint, skipEndpointGuard)
        const details = webPush.generateRequestDetails(
          subscription as webPush.PushSubscription,
          JSON.stringify(payload),
          {
            ...(this.vapidDetails ? { vapidDetails: this.vapidDetails } : {}),
            ...requestOptions,
          },
        )
        return await sendPinnedRequest(target, details)
      }

      if (!skipEndpointGuard) {
        await assertSafePushEndpoint(subscription.endpoint)
      }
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
   * Sends a push notification to multiple subscriptions with bounded concurrency.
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
    const results: SendManyResult[] = new Array<SendManyResult>(subscriptions.length)
    let cursor = 0
    const workers = Array.from(
      { length: Math.min(PUSH_SEND_CONCURRENCY, subscriptions.length) },
      async () => {
        for (;;) {
          const index = cursor
          cursor += 1
          const subscription = subscriptions[index]
          if (!subscription) return
          try {
            const result = await this.send(subscription, payload, options)
            results[index] = { subscription, result }
          } catch (error) {
            results[index] = {
              subscription,
              error: error instanceof Error ? error : new Error(String(error)),
            }
          }
        }
      },
    )
    await Promise.all(workers)
    return results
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
