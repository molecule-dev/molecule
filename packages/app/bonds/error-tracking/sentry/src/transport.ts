/**
 * Envelope delivery over `fetch`, with a `navigator.sendBeacon` fallback.
 *
 * - Requests carry no custom headers (the key is in the URL), so the browser
 *   sends a simple CORS request with no preflight.
 * - `keepalive: true` lets a report started during page unload finish. The
 *   browser caps in-flight keepalive bodies at 64 KiB in total, so requests
 *   beyond that budget go without keepalive instead of failing.
 * - `referrerPolicy: 'strict-origin'` keeps the page's full URL (which may
 *   hold tokens) out of the `Referer` header sent to Sentry.
 * - Sentry's rate limits (`429`, `X-Sentry-Rate-Limits`, `Retry-After`) pause
 *   sending, so an error loop cannot flood the network.
 * - Nothing here throws or rejects. A rejected event or unreachable server
 *   logs ONE console warning per provider, naming the likely cause.
 *
 * @module
 */

import { errorMessage } from './warn.js'

/** Total keepalive body bytes allowed in flight (the browser limit is 65,536). */
const KEEPALIVE_BYTES = 60_000

/** Most keepalive requests in flight at once (Chrome's per-renderer limit is 15+). */
const KEEPALIVE_REQUESTS = 15

/** Pause when a 429 names no retry time. */
const DEFAULT_RETRY_AFTER_MS = 60_000

/** Default `flush()` timeout. */
export const DEFAULT_FLUSH_TIMEOUT_MS = 2_000

/** The subset of `Headers` the rate-limit parser needs. */
interface HeaderReader {
  get(name: string): string | null
}

/** Parse `Retry-After` (seconds or an HTTP date) into milliseconds. */
const retryAfterMs = (value: string | null, now: number): number => {
  if (value === null) return DEFAULT_RETRY_AFTER_MS
  const seconds = Number(value.trim())
  if (value.trim() !== '' && Number.isFinite(seconds)) return Math.max(0, seconds * 1000)
  const date = Date.parse(value)
  return Number.isFinite(date) ? Math.max(0, date - now) : DEFAULT_RETRY_AFTER_MS
}

/**
 * Computes until when sending must pause, from a Sentry response.
 * `X-Sentry-Rate-Limits` groups apply when they name no category or the
 * `error` / `default` category; otherwise a `429` falls back to `Retry-After`.
 *
 * @param headers - The response headers.
 * @param status - The response status.
 * @param now - The current time in milliseconds.
 * @returns The time (ms since the epoch) sending may resume, or `0` for no limit.
 */
export const rateLimitUntil = (headers: HeaderReader, status: number, now: number): number => {
  const limits = headers.get('x-sentry-rate-limits')
  if (limits) {
    let until = 0
    for (const group of limits.split(',')) {
      const [retryAfter = '', categories = ''] = group.trim().split(':')
      const seconds = Number.parseInt(retryAfter, 10)
      const list = categories.split(';').filter(Boolean)
      if (list.length > 0 && !list.includes('error') && !list.includes('default')) continue
      const delay = Number.isFinite(seconds) ? seconds * 1000 : DEFAULT_RETRY_AFTER_MS
      until = Math.max(until, now + delay)
    }
    return until
  }
  return status === 429 ? now + retryAfterMs(headers.get('retry-after'), now) : 0
}

/**
 * Delivers serialized envelopes to one endpoint.
 */
export interface Transport {
  /**
   * Starts delivering one envelope. Never throws.
   *
   * @param body - The envelope body.
   * @returns `true` when a request was started, `false` when the event was dropped.
   */
  send(body: string): boolean

  /**
   * Whether Sentry asked the client to pause sending.
   *
   * @returns `true` while rate limited.
   */
  isRateLimited(): boolean

  /**
   * Waits for in-flight requests, including ones started while waiting.
   *
   * @param timeoutMs - Maximum time to wait.
   * @returns `true` when all requests settled within the timeout.
   */
  flush(timeoutMs?: number): Promise<boolean>
}

const encoder = new TextEncoder()

/**
 * Creates the transport for one Sentry envelope endpoint.
 *
 * @param endpoint - The envelope URL from `envelopeEndpoint()`.
 * @param host - The Sentry host, named in the "unreachable" warning.
 * @returns The transport.
 */
export const createTransport = (endpoint: string, host: string): Transport => {
  const pending = new Set<Promise<void>>()
  let keepaliveBytes = 0
  let keepaliveRequests = 0
  let pausedUntil = 0
  let warnedRejected = false
  let warnedUnreachable = false

  const onResponse = (response: Response | undefined): void => {
    let status: number
    try {
      if (!response) return
      status = response.status
      const until = rateLimitUntil(response.headers, status, Date.now())
      if (until > pausedUntil) pausedUntil = until
    } catch (_error) {
      // A malformed Response (a stubbed fetch, a broken polyfill): nothing to learn from it.
      return
    }
    if (status >= 400 && status < 500 && status !== 429) {
      if (warnedRejected) return
      warnedRejected = true
      console.warn(
        `[error-tracking] Sentry rejected an event with HTTP ${status}. Check the DSN ` +
          "(VITE_SENTRY_DSN) and that this site's domain is in the Sentry project's Allowed Domains.",
      )
    }
  }

  const onNetworkError = (error: unknown): void => {
    if (warnedUnreachable) return
    warnedUnreachable = true
    console.warn(
      `[error-tracking] Could not reach Sentry at ${host} (${errorMessage(error)}). Events are ` +
        'dropped while the network or a content blocker blocks that host.',
    )
  }

  const beacon = (body: string): boolean => {
    const navigatorApi = globalThis.navigator as Navigator | undefined
    if (typeof navigatorApi?.sendBeacon !== 'function') return false
    try {
      return navigatorApi.sendBeacon(endpoint, body)
    } catch (error) {
      onNetworkError(error)
      return false
    }
  }

  const send = (body: string): boolean => {
    if (Date.now() < pausedUntil) return false
    if (typeof globalThis.fetch !== 'function') return beacon(body)
    const size = encoder.encode(body).length
    const keepalive =
      keepaliveRequests < KEEPALIVE_REQUESTS && keepaliveBytes + size <= KEEPALIVE_BYTES
    if (keepalive) {
      keepaliveBytes += size
      keepaliveRequests++
    }
    const release = (): void => {
      if (!keepalive) return
      keepaliveBytes -= size
      keepaliveRequests--
    }
    let request: Promise<void>
    try {
      request = globalThis
        .fetch(endpoint, { method: 'POST', body, keepalive, referrerPolicy: 'strict-origin' })
        .then(onResponse, onNetworkError)
        .finally(() => {
          release()
          pending.delete(request)
        })
    } catch (error) {
      // fetch threw synchronously (a broken polyfill, an invalid init in an old engine).
      release()
      onNetworkError(error)
      return beacon(body)
    }
    pending.add(request)
    return true
  }

  const flush = async (timeoutMs: number = DEFAULT_FLUSH_TIMEOUT_MS): Promise<boolean> => {
    if (pending.size === 0) return true
    let timer: ReturnType<typeof setTimeout> | undefined
    const timedOut = new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(false), Math.max(0, timeoutMs))
    })
    const drained = (async (): Promise<boolean> => {
      while (pending.size > 0) await Promise.allSettled([...pending])
      return true
    })()
    try {
      return await Promise.race([drained, timedOut])
    } finally {
      clearTimeout(timer)
    }
  }

  return { send, isRateLimited: () => Date.now() < pausedUntil, flush }
}
