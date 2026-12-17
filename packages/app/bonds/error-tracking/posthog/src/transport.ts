/**
 * Event delivery to PostHog's `/capture/` endpoint over `fetch`, with a
 * `navigator.sendBeacon` fallback.
 *
 * - The JSON body is sent base64-encoded as `text/plain` with
 *   `?compression=base64`, the encoding PostHog's own browser SDK uses for
 *   beacons. A `text/plain` body is a simple CORS request: no preflight,
 *   and it still goes out during page unload.
 * - `keepalive: true` lets a report started during page unload finish. The
 *   browser caps in-flight keepalive bodies at 64 KiB in total, so requests
 *   beyond that budget go without keepalive instead of failing.
 * - `referrerPolicy: 'strict-origin'` keeps the page's full URL (which may
 *   hold tokens) out of the `Referer` header sent to PostHog.
 * - A `429` pauses sending until `Retry-After` passes, so an error loop
 *   cannot flood the network.
 * - Nothing here throws or rejects. A rejected event or unreachable host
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

/**
 * Builds the capture URL for an ingestion host: an absolute `http(s)` URL
 * (an optional path prefix is kept) or a same-origin path such as `/ingest`.
 *
 * @param host - The `host` option.
 * @returns The URL, or `null` when the host is not usable.
 */
export const captureEndpoint = (host: string): string | null => {
  const trimmed = host.trim().replace(/\/+$/, '')
  if (/^\/[^/]/.test(trimmed)) return `${trimmed}/capture/?compression=base64`
  let url: URL
  try {
    url = new URL(trimmed)
  } catch (_error) {
    // Not an absolute URL and not a path.
    return null
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return null
  if (url.username || url.password || url.search || url.hash) return null
  return `${url.origin}${url.pathname.replace(/\/+$/, '')}/capture/?compression=base64`
}

const encoder = new TextEncoder()

/**
 * Encodes a JSON body for the `compression=base64` capture endpoint: UTF-8,
 * then base64.
 *
 * @param json - The serialized event.
 * @returns The base64 text.
 */
export const encodeBody = (json: string): string => {
  const bytes = encoder.encode(json)
  let binary = ''
  // Chunked so a large event never exceeds the engine's argument limit.
  for (let index = 0; index < bytes.length; index += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(index, index + 0x8000))
  }
  return btoa(binary)
}

/**
 * Computes until when sending must pause, from a PostHog response: a `429`
 * pauses for `Retry-After` (seconds or an HTTP date), 60 s when absent.
 *
 * @param headers - The response headers.
 * @param status - The response status.
 * @param now - The current time in milliseconds.
 * @returns The time (ms since the epoch) sending may resume, or `0` for no limit.
 */
export const rateLimitUntil = (headers: HeaderReader, status: number, now: number): number => {
  if (status !== 429) return 0
  const value = headers.get('retry-after')
  if (value === null || value.trim() === '') return now + DEFAULT_RETRY_AFTER_MS
  const seconds = Number(value.trim())
  if (Number.isFinite(seconds)) return now + Math.max(0, seconds * 1000)
  const date = Date.parse(value)
  return Number.isFinite(date) ? Math.max(now, date) : now + DEFAULT_RETRY_AFTER_MS
}

/**
 * Delivers encoded events to one endpoint.
 */
export interface Transport {
  /**
   * Starts delivering one encoded event. Never throws.
   *
   * @param body - The base64 body from {@link encodeBody}.
   * @returns `true` when a request was started, `false` when the event was dropped.
   */
  send(body: string): boolean

  /**
   * Whether PostHog asked the client to pause sending.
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

/**
 * Creates the transport for one PostHog capture endpoint.
 *
 * @param endpoint - The URL from {@link captureEndpoint}.
 * @param host - The ingestion host, named in the "unreachable" warning.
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
        `[error-tracking] PostHog rejected an event with HTTP ${status}. Check the project API ` +
          'key (VITE_POSTHOG_KEY, starts with phc_) and that the host (VITE_POSTHOG_HOST) is your ' +
          "project's region: https://us.i.posthog.com or https://eu.i.posthog.com.",
      )
    }
  }

  const onNetworkError = (error: unknown): void => {
    if (warnedUnreachable) return
    warnedUnreachable = true
    console.warn(
      `[error-tracking] Could not reach PostHog at ${host} (${errorMessage(error)}). Events are ` +
        'dropped while the network or a content blocker blocks that host; a same-origin reverse ' +
        'proxy (host: "/ingest") avoids blockers.',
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
    // base64 is ASCII: one byte per character.
    const size = body.length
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
