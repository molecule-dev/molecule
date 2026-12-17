/**
 * Internal HTTP layer: credential + base-URL resolution, the tracked `fetch`
 * wrapper every Mux call goes through, and JSON narrowing helpers.
 *
 * Not re-exported from the package barrel — the public surface is the
 * functions in `assets.ts`, `playback.ts`, `webhook.ts` and `provider.ts`.
 *
 * @module
 */

// Side-effect imports: fail fast in browser bundles with THIS package's name,
// then register secret definitions before any config lookup.
import './browser-guard.js'
import './secrets.js'

import { trackBondFailure } from '@molecule/api-analytics'
import { configNotConfiguredError } from '@molecule/api-secrets'

import { MUX_DEFAULT_BASE_URL } from './constants.js'
import { MuxApiError, type MuxErrorBody, MuxInvalidResponseError } from './errors.js'
import type { MuxClientConfig } from './types.js'

/** Bond name reported with every `bond.failure` event. */
export const BOND_NAME = 'media-streaming-mux'

/** Default per-request timeout for REST and playback requests. */
export const DEFAULT_REQUEST_TIMEOUT_MS = 30_000

/** Hostnames treated as loopback, where plain `http:` is allowed (local mocks). */
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]'])

/**
 * Whether a value is a non-null object (a JSON object on the wire).
 *
 * @param value - The parsed value.
 * @returns `true` for a non-null object.
 */
export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/**
 * Parses a response body as JSON, tolerating an empty or non-JSON body.
 *
 * @param text - The raw response text.
 * @returns The parsed value, or `undefined` when the body is empty or not JSON.
 */
export const parseJson = (text: string): unknown => {
  if (!text) return undefined
  try {
    return JSON.parse(text)
  } catch (_error) {
    // Intentional: a non-JSON body (a CDN error page) is reported by the
    // caller through the raw text, so there is nothing to log here.
    return undefined
  }
}

/**
 * Narrows a parsed Mux error response. Mux answers `{ error: { type, messages } }`
 * for most failures and `{ errors: [...] }` for rate limiting (429).
 *
 * @param parsed - The parsed response body.
 * @returns The error body, or `undefined` when the body has neither shape.
 */
export const toErrorBody = (parsed: unknown): MuxErrorBody | undefined => {
  if (!isRecord(parsed)) return undefined
  const strings = (value: unknown): string[] =>
    Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : []
  if (isRecord(parsed.error)) {
    return {
      type: typeof parsed.error.type === 'string' ? parsed.error.type : undefined,
      messages: strings(parsed.error.messages),
    }
  }
  if (Array.isArray(parsed.errors)) return { type: undefined, messages: strings(parsed.errors) }
  return undefined
}

/**
 * Validates a configured base URL: `https:`, or `http:` on a loopback host
 * only (HTTP Basic credentials must never travel in cleartext).
 *
 * @param raw - The configured URL.
 * @param label - Where it came from, for the error message.
 * @returns The URL without trailing slashes.
 * @throws {Error} When the URL is unparsable or not https/loopback-http.
 */
export const assertSecureBaseUrl = (raw: string, label: string): string => {
  let parsed: URL | undefined
  try {
    parsed = new URL(raw)
  } catch (_error) {
    // Intentional: reported below with the offending value.
    parsed = undefined
  }
  const allowed =
    parsed !== undefined &&
    (parsed.protocol === 'https:' ||
      (parsed.protocol === 'http:' && LOOPBACK_HOSTS.has(parsed.hostname)))
  if (!allowed) {
    throw new Error(
      `${label} must be an https URL (plain http is allowed only for localhost) — got ${JSON.stringify(raw)}`,
    )
  }
  return raw.replace(/\/+$/, '')
}

/** Credentials and endpoint resolved for one request. */
interface ResolvedClient {
  baseUrl: string
  authorization: string
  timeoutMs: number
}

/**
 * Resolves credentials and the base URL for ONE request, reading the
 * environment now (never at import) so secrets loaded after startup apply.
 *
 * @param config - Explicit overrides; unset fields fall back to the environment.
 * @returns The request settings.
 * @throws {Error} `config.notConfigured` (503) when a token is missing.
 */
const resolveClient = (config: MuxClientConfig): ResolvedClient => {
  const tokenId = config.tokenId || process.env.MUX_TOKEN_ID
  if (!tokenId) throw configNotConfiguredError('MUX_TOKEN_ID', 'Mux Video API access')
  const tokenSecret = config.tokenSecret || process.env.MUX_TOKEN_SECRET
  if (!tokenSecret) throw configNotConfiguredError('MUX_TOKEN_SECRET', 'Mux Video API access')
  const baseUrl = assertSecureBaseUrl(
    config.baseUrl || process.env.MUX_BASE_URL || MUX_DEFAULT_BASE_URL,
    config.baseUrl ? 'Mux baseUrl' : 'MUX_BASE_URL',
  )
  return {
    baseUrl,
    authorization: `Basic ${Buffer.from(`${tokenId}:${tokenSecret}`).toString('base64')}`,
    timeoutMs: config.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
  }
}

/**
 * The `bond.failure` error name for a failed Mux call.
 *
 * @param error - The thrown value.
 * @returns `MuxHttp<status>`, `MuxTimeout`, the bond error's own name, or `MuxNetworkError`.
 */
const failureName = (error: unknown): string => {
  if (error instanceof MuxApiError) return `MuxHttp${error.status}`
  if (error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')) {
    return 'MuxTimeout'
  }
  if (error instanceof Error && error.name.startsWith('Mux')) return error.name
  return 'MuxNetworkError'
}

/**
 * Reports a vendor failure to `@molecule/api-analytics` (best-effort, throttled).
 *
 * @param operation - The bond operation that failed.
 * @param error - The failure.
 */
export const reportFailure = (operation: string, error: unknown): void => {
  trackBondFailure({ bond: BOND_NAME, operation, error: { name: failureName(error) } })
}

/**
 * Performs one request to a Mux service. Network failures, timeouts and
 * non-2xx answers are reported via `trackBondFailure` and rethrown; a non-2xx
 * answer becomes a {@link MuxApiError}. With `redirect: 'manual'` a 3xx answer
 * is returned (with its `location`) so the caller can vet the target first.
 *
 * @param operation - The bond operation (telemetry label).
 * @param url - Absolute request URL.
 * @param init - Fetch options.
 * @param service - Which Mux service is called (used in error messages).
 * @returns The response status, body bytes and `Location` header.
 */
export const sendTracked = async (
  operation: string,
  url: string,
  init: RequestInit,
  service: string,
): Promise<{ status: number; bytes: Buffer; location: string | null }> => {
  try {
    const response = await fetch(url, init)
    const bytes = Buffer.from(await response.arrayBuffer())
    const isRedirect = response.status >= 300 && response.status < 400
    if (!response.ok && !(init.redirect === 'manual' && isRedirect)) {
      const text = bytes.toString('utf8')
      throw new MuxApiError(response.status, toErrorBody(parseJson(text)), text, service)
    }
    return { status: response.status, bytes, location: response.headers.get('location') }
  } catch (error) {
    reportFailure(operation, error)
    throw error
  }
}

/**
 * Calls the Mux Video REST API with HTTP Basic auth.
 *
 * @param config - Credential / endpoint overrides.
 * @param operation - The bond operation (telemetry label).
 * @param method - HTTP method.
 * @param path - Path below the base URL (starting with `/`).
 * @param body - JSON request body, if any.
 * @returns The parsed JSON response (`undefined` for an empty body, e.g. 204).
 */
export const muxApiRequest = async (
  config: MuxClientConfig,
  operation: string,
  method: 'GET' | 'POST' | 'DELETE',
  path: string,
  body?: Record<string, unknown>,
): Promise<unknown> => {
  const client = resolveClient(config)
  const headers: Record<string, string> = {
    Authorization: client.authorization,
    Accept: 'application/json',
  }
  if (body !== undefined) headers['Content-Type'] = 'application/json'
  const { bytes } = await sendTracked(
    operation,
    `${client.baseUrl}${path}`,
    {
      method,
      // Never follow a redirect with Basic credentials attached.
      redirect: 'error',
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(client.timeoutMs),
    },
    'Mux API',
  )
  return parseJson(bytes.toString('utf8'))
}

/**
 * Extracts the `data` object of a Mux API response envelope.
 *
 * @param parsed - The parsed response body.
 * @param operation - The bond operation (telemetry label).
 * @returns The `data` object.
 * @throws {MuxInvalidResponseError} When the envelope has no `data` object.
 */
export const readData = (parsed: unknown, operation: string): Record<string, unknown> => {
  if (isRecord(parsed) && isRecord(parsed.data)) return parsed.data
  throw invalidResponse(operation, 'missing the `data` object')
}

/**
 * Builds and reports a {@link MuxInvalidResponseError}.
 *
 * @param operation - The bond operation that received the response.
 * @param detail - What was missing or malformed.
 * @returns The error, ready to throw.
 */
export const invalidResponse = (operation: string, detail: string): MuxInvalidResponseError => {
  const error = new MuxInvalidResponseError(operation, detail)
  reportFailure(operation, error)
  return error
}
