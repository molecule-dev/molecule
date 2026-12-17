/**
 * Plausible event transport: one small `POST <apiHost>/api/event` per event, through the
 * browser's own `fetch` or `navigator.sendBeacon`.
 *
 * @module
 */

import type { PlausibleEventPayload, PlausibleTransport } from './types.js'

/**
 * Plausible Cloud's origin, where events go by default. For a self-hosted instance or a proxy,
 * pass `apiHost` to `createProvider`.
 */
export const PLAUSIBLE_DEFAULT_API_HOST = 'https://plausible.io'

/** Path of Plausible's event endpoint under the API host. */
export const PLAUSIBLE_EVENT_PATH = '/api/event'

/**
 * A non-2xx response from Plausible's event endpoint (a `400` names the field Plausible refused,
 * such as an empty event name or a URL over its size limit). `status` is the HTTP status and
 * `body` the raw response text. Plausible answers `202` for every event it accepts, including
 * ones it then drops, so this error means the request itself was refused.
 */
export class PlausibleApiError extends Error {
  /** HTTP status of the Plausible response. */
  readonly status: number
  /** The raw response text. */
  readonly body: string

  /**
   * Builds the error from a non-2xx Plausible response.
   * @param status - HTTP status of the response.
   * @param body - The raw response text.
   */
  constructor(status: number, body: string) {
    super(`Plausible API error ${status}: ${body.trim().slice(0, 200) || 'no response body'}`)
    this.name = 'PlausibleApiError'
    this.status = status
    this.body = body
  }
}

/**
 * Resolves the URL events are posted to. A host written without a scheme
 * (`plausible.example.com`) gets `https://`: as written, `fetch` would read it as a path on the
 * app's own origin. A value that already ends in `/api/event` is not given the path twice.
 *
 * @param apiHost - Origin (or same-origin path prefix such as `/stats`) of the Plausible
 * instance. Defaults to {@link PLAUSIBLE_DEFAULT_API_HOST}; trailing slashes are ignored.
 * @returns `<apiHost>/api/event`.
 */
export const resolveEventEndpoint = (apiHost?: string): string => {
  let base = (apiHost?.trim() || PLAUSIBLE_DEFAULT_API_HOST).replace(/\/+$/, '')
  if (base.endsWith(PLAUSIBLE_EVENT_PATH)) base = base.slice(0, -PLAUSIBLE_EVENT_PATH.length)
  if (base !== '' && !base.startsWith('/') && !/^[a-z][a-z\d+.-]*:\/\//i.test(base)) {
    base = `https://${base}`
  }
  return `${base}${PLAUSIBLE_EVENT_PATH}`
}

/**
 * Hands the request to `navigator.sendBeacon`.
 * @param endpoint - The event endpoint URL.
 * @param body - The JSON text to send (a string body is sent as `text/plain`).
 * @returns `true` when the browser queued it; `false` when it has no `sendBeacon` or refused.
 */
const queueBeacon = (endpoint: string, body: string): boolean => {
  if (typeof navigator === 'undefined' || typeof navigator.sendBeacon !== 'function') return false
  try {
    return navigator.sendBeacon(endpoint, body)
  } catch (_error) {
    // Intentional: a browser that throws here could not queue the beacon; the caller sends the
    // same request with fetch, which reports any real failure.
    return false
  }
}

/**
 * Reads the text of a refused response for the error.
 * @param response - The non-2xx response.
 * @returns The response text, or an empty string when it cannot be read.
 */
const readBody = async (response: Response): Promise<string> => {
  try {
    return await response.text()
  } catch (_error) {
    // Intentional: the status already says the request was refused; an unreadable body adds
    // nothing to report.
    return ''
  }
}

/**
 * Sends one event to Plausible. The request is the one Plausible's own script makes (a
 * `text/plain` JSON body with `keepalive`, so it needs no CORS preflight and survives the page
 * closing), plus two privacy settings of its own: no cookies (`credentials: 'omit'`) and no
 * `Referer` header, so the scrubbed URL in the body is the only one that leaves the browser.
 * With the `beacon` transport the browser queues the request instead and nothing can be read
 * back; `fetch` is used when it cannot be queued.
 *
 * @param endpoint - The event endpoint URL, from `resolveEventEndpoint`.
 * @param payload - The event body, from `buildEventPayload`.
 * @param transport - `'fetch'` (the default) or `'beacon'`.
 * @returns A promise that resolves once Plausible accepted the request or the browser queued it.
 * @throws {PlausibleApiError} When Plausible answers with a non-2xx status.
 * @throws {TypeError} When the request cannot be made at all (offline, or blocked by an ad blocker).
 */
export const sendEvent = async (
  endpoint: string,
  payload: PlausibleEventPayload,
  transport: PlausibleTransport = 'fetch',
): Promise<void> => {
  const body = JSON.stringify(payload)
  if (transport === 'beacon' && queueBeacon(endpoint, body)) return
  const response = await fetch(endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'text/plain' },
    body,
    keepalive: true,
    credentials: 'omit',
    referrerPolicy: 'no-referrer',
  })
  if (!response.ok) throw new PlausibleApiError(response.status, await readBody(response))
}
