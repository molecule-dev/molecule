/**
 * Plausible Events API client — one `fetch` to `POST /api/event` per event.
 *
 * @module
 */

import { isIP } from 'node:net'

// Side-effect import: registers this bond's secret definitions so the
// runtime registry is populated even when transport.js is imported directly
// (not through the package barrel).
import './secrets.js'

import { trackBondFailure } from '@molecule/api-analytics'
import { configNotConfiguredError } from '@molecule/api-secrets'

import type {
  PlausibleErrorBody,
  PlausibleEvent,
  PlausibleEventPayload,
  PlausiblePropValue,
  PlausibleSendOptions,
  PlausibleSendResult,
} from './types.js'
import { getPlausibleVisitor } from './visitor.js'

/** Plausible Cloud's origin. Override with `PLAUSIBLE_BASE_URL` (a self-hosted instance or a proxy). */
export const PLAUSIBLE_DEFAULT_BASE_URL = 'https://plausible.io'

/** The event name `trackBondFailure` reports failures under. */
const BOND_FAILURE_EVENT = 'bond.failure'

/** Plausible's documented limits for custom properties. */
const MAX_PROPS = 30
const MAX_PROP_NAME_LENGTH = 300
const MAX_PROP_VALUE_LENGTH = 2000

const DEFAULT_TIMEOUT_MS = 10_000
const MIN_TIMEOUT_MS = 100

/** The longest piece of a non-JSON error response quoted in an error message. */
const MAX_ERROR_TEXT_LENGTH = 300

/** A URL that names its own scheme (`https://…`, `app://…`). */
const ABSOLUTE_URL = /^[a-z][a-z0-9+.-]*:/i

/**
 * A non-2xx response from the Plausible Events API.
 *
 * `status` is the HTTP status, `code` is the first request field Plausible
 * rejected (`domain`, `url`, `name`, …) when the body named one, and `body` is
 * the parsed error body. Deliberately NOT tagged with `statusCode` /
 * `errorKey`: Plausible's status describes OUR request to Plausible, not the
 * caller's request to the app, so the API middleware must fall through to its
 * generic 500 rather than echo it.
 */
export class PlausibleApiError extends Error {
  /** HTTP status of the Plausible response. */
  readonly status: number
  /** The first request field Plausible rejected, when the body named one. */
  readonly code: string | undefined
  /** The parsed error body, when the response was a JSON object. */
  readonly body: PlausibleErrorBody | undefined

  /**
   * Builds the error from a non-2xx Plausible response.
   * @param status - HTTP status of the response.
   * @param body - The parsed error body, if the response was a JSON object.
   * @param rawBody - The raw response text (used in the message when the body was not JSON).
   */
  constructor(status: number, body: PlausibleErrorBody | undefined, rawBody: string) {
    const fields = Object.entries(body?.errors ?? {})
    const code = fields[0]?.[0]
    const detail =
      fields.map(([field, messages]) => `${field} ${messages.join(', ')}`).join('; ') ||
      body?.error ||
      rawBody.trim().slice(0, MAX_ERROR_TEXT_LENGTH) ||
      'no response body'
    super(`Plausible API error ${status}${code ? ` (${code})` : ''}: ${detail}`)
    this.name = 'PlausibleApiError'
    this.status = status
    this.code = code
    this.body = body
  }
}

/**
 * Whether a value is a plain JSON object.
 * @param value - The value to test.
 * @returns `true` for a non-null, non-array object.
 */
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/**
 * Parses a response body as JSON, tolerating an empty or non-JSON body.
 * @param text - The raw response text.
 * @returns The parsed value, or `undefined` when the body is empty or not JSON.
 */
const parseJson = (text: string): unknown => {
  if (!text) return undefined
  try {
    return JSON.parse(text)
  } catch (_error) {
    // Intentional: a non-JSON body (an HTML gateway page, plain text) is
    // reported by the caller via the raw text, so there is nothing to log here.
    return undefined
  }
}

/**
 * Narrows a parsed error response to Plausible's `{ errors: { field: [message] } }` shape.
 * @param parsed - The parsed response body.
 * @returns The error body, or `undefined` when the body was not a JSON object.
 */
const toErrorBody = (parsed: unknown): PlausibleErrorBody | undefined => {
  if (!isRecord(parsed)) return undefined
  const errors: Record<string, string[]> = {}
  if (isRecord(parsed.errors)) {
    for (const [field, value] of Object.entries(parsed.errors)) {
      const messages = (Array.isArray(value) ? value : [value]).filter(
        (message): message is string => typeof message === 'string',
      )
      if (messages.length > 0) errors[field] = messages
    }
  }
  return { errors, error: typeof parsed.error === 'string' ? parsed.error : undefined }
}

/**
 * Reads a response body, tolerating a connection that ends mid-body.
 * @param response - The response.
 * @returns The body text, or an empty string when it could not be read.
 */
const readText = async (response: Response): Promise<string> => {
  try {
    return await response.text()
  } catch (_error) {
    // Intentional: the status alone decides the outcome; a body cut off after
    // a 202 must not turn an accepted event into a failure.
    return ''
  }
}

/**
 * Picks the first value that is set and not blank.
 * @param values - Candidates, in order of preference.
 * @returns The first non-blank value, trimmed, or `undefined`.
 */
const firstSet = (...values: Array<string | undefined>): string | undefined => {
  for (const value of values) {
    const trimmed = typeof value === 'string' ? value.trim() : ''
    if (trimmed) return trimmed
  }
  return undefined
}

/**
 * Cleans a configured site domain: a domain in Plausible never has a scheme
 * or a trailing slash, so both are removed from each comma-separated entry.
 * @param value - The configured domain(s).
 * @returns The domain(s) as Plausible expects them, or an empty string.
 */
const cleanDomain = (value: string | undefined): string =>
  (value ?? '')
    .split(',')
    .map((entry) =>
      entry
        .trim()
        .replace(/^https?:\/\//i, '')
        .replace(/\/+$/, ''),
    )
    .filter((entry) => entry !== '')
    .join(',')

/**
 * Cuts text to a maximum length without splitting a surrogate pair.
 * @param text - The text.
 * @param max - The most UTF-16 code units to keep.
 * @returns The text, cut if it was longer.
 */
const cut = (text: string, max: number): string => {
  if (text.length <= max) return text
  const last = text.charCodeAt(max - 1)
  return text.slice(0, last >= 0xd800 && last <= 0xdbff ? max - 1 : max)
}

/**
 * Turns one property value into a scalar Plausible accepts.
 * @param value - Any value.
 * @returns The scalar, or `undefined` when the value has nothing to send.
 */
const toPropValue = (value: unknown): PlausiblePropValue | undefined => {
  if (typeof value === 'boolean') return value
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined
  if (typeof value === 'bigint') return value.toString()
  if (typeof value === 'string') return value === '' ? undefined : cut(value, MAX_PROP_VALUE_LENGTH)
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? undefined : value.toISOString()
  }
  if (typeof value !== 'object' || value === null) return undefined
  try {
    const json: unknown = JSON.stringify(value, (_key, nested: unknown) =>
      typeof nested === 'bigint' ? nested.toString() : nested,
    )
    return typeof json === 'string' ? cut(json, MAX_PROP_VALUE_LENGTH) : undefined
  } catch (_error) {
    // Intentional: a value that cannot be serialized (a cycle, a throwing
    // getter) is left out; the rest of the event is still sent.
    return undefined
  }
}

/**
 * Fits custom properties to Plausible's limits (scalars only, 30 per event,
 * names up to 300 characters, values up to 2000).
 * @param props - The caller's properties.
 * @returns The properties to send, or `undefined` when none remain.
 */
const toProps = (
  props: Record<string, unknown> | undefined,
): Record<string, PlausiblePropValue> | undefined => {
  const kept: Record<string, PlausiblePropValue> = {}
  let count = 0
  for (const [name, raw] of Object.entries(props ?? {})) {
    if (count === MAX_PROPS) break
    if (name === '' || name.length > MAX_PROP_NAME_LENGTH) continue
    const value = toPropValue(raw)
    if (value === undefined) continue
    kept[name] = value
    count++
  }
  return count > 0 ? kept : undefined
}

/**
 * Resolves a page reference to an absolute URL.
 * @param value - An absolute URL or a path.
 * @param base - The absolute URL a path is resolved against.
 * @returns The absolute URL, or `undefined` when no page was given.
 */
const resolveUrl = (value: string | undefined, base: string): string | undefined => {
  const page = firstSet(value)
  if (page === undefined) return undefined
  if (ABSOLUTE_URL.test(page)) return page
  try {
    return new URL(page, base).href
  } catch (_error) {
    // Intentional: the base is not a parseable URL (a site named after an app
    // rather than a host), so the path is joined to it as plain text.
    return `${base.replace(/\/+$/, '')}/${page.replace(/^\/+/, '')}`
  }
}

/**
 * Cleans a `User-Agent` for use as a request header: only printable ASCII is
 * a valid header value, so anything else is removed.
 * @param value - The visitor's `User-Agent`.
 * @returns The header value, or `undefined` when nothing usable remains.
 */
const toUserAgent = (value: string | undefined): string | undefined => {
  if (typeof value !== 'string') return undefined
  return value.replace(/[^\x20-\x7e]/g, '').trim() || undefined
}

/**
 * Builds the `X-Forwarded-For` value from a visitor's IP address (or a
 * comma-separated list of them). Only real IP addresses are kept, and an
 * IPv4-mapped IPv6 address (`::ffff:203.0.113.7`) is sent as plain IPv4.
 * @param value - The visitor's IP address(es).
 * @returns The header value, or `undefined` when no valid address was given.
 */
const toForwardedFor = (value: string | undefined): string | undefined => {
  if (typeof value !== 'string') return undefined
  const addresses = value
    .split(',')
    .map((entry) => entry.trim().replace(/^::ffff:(?=\d+\.\d+\.\d+\.\d+$)/i, ''))
    .filter((entry) => isIP(entry) !== 0)
  return addresses.length > 0 ? addresses.join(', ') : undefined
}

/**
 * Reads Plausible's `x-plausible-dropped` response header.
 * @param header - The header value, or `null` when the header is absent.
 * @returns How many events Plausible discarded (0 when the header is absent).
 */
const droppedCount = (header: string | null): number => {
  if (header === null) return 0
  const count = Number.parseInt(header, 10)
  return Number.isFinite(count) && count >= 0 ? count : 1
}

/**
 * Sends one event. Configuration is read here, on every call — never at
 * import time — so a `PLAUSIBLE_DOMAIN` / `PLAUSIBLE_BASE_URL` resolved into
 * `process.env` after this module is imported is the value used.
 * @param event - The event.
 * @param options - Site, endpoint and visitor overrides.
 * @returns What Plausible answered.
 */
async function postEvent(
  event: PlausibleEvent,
  options: PlausibleSendOptions,
): Promise<PlausibleSendResult> {
  const domain = cleanDomain(firstSet(options.domain, process.env.PLAUSIBLE_DOMAIN))
  if (!domain) {
    // Tagged config-missing error → clean 503 + 'config.notConfigured'
    // instead of an opaque Plausible 400 for a blank domain.
    throw configNotConfiguredError('PLAUSIBLE_DOMAIN', 'Plausible analytics')
  }

  const baseUrl = (
    firstSet(options.baseUrl, process.env.PLAUSIBLE_BASE_URL) ?? PLAUSIBLE_DEFAULT_BASE_URL
  ).replace(/\/+$/, '')
  const siteRoot = `${(firstSet(options.siteUrl) ?? `https://${domain.split(',')[0]}`).replace(/\/+$/, '')}/`
  const visitor = options.visitor ?? getPlausibleVisitor() ?? {}
  const visitorPage = resolveUrl(visitor.url, siteRoot)
  const pageBase = visitorPage ?? siteRoot

  const payload: PlausibleEventPayload = {
    name: event.name,
    url: resolveUrl(event.url, pageBase) ?? pageBase,
    domain,
  }
  const referrer = firstSet(event.referrer)
  if (referrer !== undefined) payload.referrer = referrer
  const props = toProps(event.props)
  if (props !== undefined) payload.props = props
  if (event.revenue !== undefined) payload.revenue = event.revenue
  if (event.interactive !== undefined) payload.interactive = event.interactive

  const headers: Record<string, string> = { 'Content-Type': 'application/json' }
  const userAgent = toUserAgent(visitor.userAgent)
  if (userAgent !== undefined) headers['User-Agent'] = userAgent
  const forwardedFor = toForwardedFor(visitor.ip)
  if (forwardedFor !== undefined) headers['X-Forwarded-For'] = forwardedFor

  const response = await fetch(`${baseUrl}/api/event`, {
    method: 'POST',
    redirect: 'error',
    headers,
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(Math.max(MIN_TIMEOUT_MS, options.timeoutMs ?? DEFAULT_TIMEOUT_MS)),
  })
  const text = await readText(response)

  if (!response.ok) {
    throw new PlausibleApiError(response.status, toErrorBody(parseJson(text)), text)
  }

  return {
    status: response.status,
    dropped: droppedCount(response.headers.get('x-plausible-dropped')),
    domain,
    visitorIp: forwardedFor !== undefined,
  }
}

/**
 * Sends one event to Plausible's Events API (`POST <base>/api/event`) and
 * resolves once Plausible has answered. The visitor's `User-Agent` and IP
 * address come from `options.visitor`, or from the surrounding
 * `runWithPlausibleVisitor()` call; without them Plausible counts the event
 * for the server itself and usually discards it (`dropped` is then above 0,
 * although the status is still 202).
 *
 * Rejects with a tagged config-missing error when no domain is configured,
 * with a {@link PlausibleApiError} on a non-2xx response, and with the
 * `fetch` error on a network failure or timeout. Every failure is reported
 * through `trackBondFailure` first — except a failed `bond.failure` event,
 * whose report would come back through this same provider.
 *
 * @param event - The event to send.
 * @param options - Site, endpoint and visitor overrides; unset fields fall back to `PLAUSIBLE_*` env vars.
 * @returns The HTTP status and how many events Plausible discarded.
 */
export async function sendPlausibleEvent(
  event: PlausibleEvent,
  options: PlausibleSendOptions = {},
): Promise<PlausibleSendResult> {
  try {
    return await postEvent(event, options)
  } catch (error) {
    if (event.name !== BOND_FAILURE_EVENT) {
      const name =
        error instanceof PlausibleApiError ? `PlausibleHttp${error.status}` : 'PlausibleError'
      trackBondFailure({ bond: 'analytics-plausible', operation: 'send', error: { name } })
    }
    throw error
  }
}
