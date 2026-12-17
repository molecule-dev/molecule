/**
 * Exa Search implementation of WebSearchProvider.
 *
 * Calls Exa's search endpoint (`POST /search`) with the account's API key and
 * maps `results` into the core's result shape, using Exa's query-relevant
 * highlights (or the page's extracted text) as each result's description.
 * Exa bills the account per request.
 *
 * @module
 */

// Side-effect import: registers this bond's secret definitions so the runtime
// registry is populated even when provider.js is imported directly (not
// through the package barrel).
import './secrets.js'

import { trackBondFailure } from '@molecule/api-analytics'
import { configNotConfiguredError } from '@molecule/api-secrets'
import type {
  WebSearchOptions,
  WebSearchProvider,
  WebSearchResult,
  WebSearchResultItem,
} from '@molecule/api-web-search'

import type {
  ExaErrorBody,
  ExaSearchRequestBody,
  ExaSearchType,
  ExaWebSearchConfig,
} from './types.js'

/** Exa's REST API base URL. Override with `EXA_BASE_URL` or `createProvider({ baseUrl })`. */
export const EXA_DEFAULT_BASE_URL = 'https://api.exa.ai'

/** The core contract's query bound. */
const MAX_QUERY_CHARS = 400

/** The core contract's result-count bound. */
const MAX_COUNT = 20

/** Result count when neither the call nor the config names one. */
const DEFAULT_COUNT = 5

/** Character budget for each result's snippet (requested from Exa and enforced locally). */
const SNIPPET_MAX_CHARS = 400

/** Timeout for `auto` / `lite` searches. */
const DEFAULT_TIMEOUT_MS = 15_000

/** Timeout for `deep-lite` / `deep` searches, which run multi-step research. */
const DEEP_TIMEOUT_MS = 60_000

/** Telemetry bond id (the package name without `@molecule/api-`). */
const BOND_ID = 'web-search-exa'

/**
 * A failed or unusable response from the Exa API.
 *
 * `status` is the HTTP status, `code` is Exa's machine-readable error `tag`
 * (e.g. `AUTHENTICATION_ERROR`, `RATE_LIMIT_ERROR`) when the body carried one, and `body` is the parsed
 * error envelope. A 2xx response whose body is not a JSON object with a
 * `results` array is reported with its (2xx) status and no `code`.
 * Deliberately NOT tagged with `statusCode` / `errorKey`: Exa's status
 * describes OUR request to Exa (a 401 is a bad key, a 402 an empty balance),
 * not the caller's request to the app, so the API middleware must fall
 * through to its generic 500 rather than echo it.
 */
export class ExaApiError extends Error {
  /** HTTP status of the Exa response. */
  readonly status: number
  /** Exa's error `tag` from the body, when present. */
  readonly code: string | undefined
  /** The parsed error envelope, when the response was JSON. */
  readonly body: ExaErrorBody | undefined

  /**
   * Builds the error from an Exa response.
   *
   * @param status - HTTP status of the response.
   * @param body - The parsed error envelope, if the response was JSON.
   * @param rawBody - The raw response text, or a description of what was wrong
   *   with it (used in the message when the envelope carries no `error`).
   */
  constructor(status: number, body: ExaErrorBody | undefined, rawBody: string) {
    const detail = body?.error ?? (rawBody.trim().slice(0, 200) || 'no response body')
    super(`Exa API error ${status}${body?.tag ? ` (${body.tag})` : ''}: ${detail}`)
    this.name = 'ExaApiError'
    this.status = status
    this.code = body?.tag
    this.body = body
  }
}

/**
 * Whether a value is a non-null object (a JSON object on the wire).
 *
 * @param value - The parsed value.
 * @returns `true` for an object.
 */
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null

/**
 * Collapses runs of whitespace (page text carries newlines and tabs) to single spaces.
 *
 * @param value - Text from Exa.
 * @returns The trimmed, single-spaced text.
 */
const collapseWhitespace = (value: string): string => value.replace(/\s+/g, ' ').trim()

/**
 * Returns the trimmed, single-spaced text of a string field, or `''`.
 *
 * @param value - A field from an Exa result.
 * @returns The cleaned text, or `''` when the field is not a string.
 */
const textOf = (value: unknown): string =>
  typeof value === 'string' ? collapseWhitespace(value) : ''

/**
 * Parses a response body as JSON, tolerating an empty or non-JSON body.
 *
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
 * Narrows a parsed error response to Exa's `{ requestId, error, tag }` envelope.
 *
 * @param parsed - The parsed response body.
 * @returns The envelope, or `undefined` when the body was not a JSON object.
 */
const toErrorBody = (parsed: unknown): ExaErrorBody | undefined => {
  if (!isRecord(parsed)) return undefined
  return {
    requestId: typeof parsed.requestId === 'string' ? parsed.requestId : undefined,
    error: typeof parsed.error === 'string' && parsed.error ? parsed.error : undefined,
    tag: typeof parsed.tag === 'string' && parsed.tag ? parsed.tag : undefined,
  }
}

/**
 * Builds one result's description: highlights first, then summary, then text,
 * single-spaced and capped at {@link SNIPPET_MAX_CHARS}.
 *
 * @param entry - One entry of Exa's `results` array.
 * @returns The description, or `undefined` when Exa returned no snippet.
 */
const describeResult = (entry: Record<string, unknown>): string | undefined => {
  const highlights = Array.isArray(entry.highlights)
    ? entry.highlights.map(textOf).filter((highlight) => highlight.length > 0)
    : []
  const snippet =
    highlights.length > 0 ? highlights.join(' ... ') : textOf(entry.summary) || textOf(entry.text)
  if (!snippet) return undefined
  return snippet.length > SNIPPET_MAX_CHARS
    ? `${snippet.slice(0, SNIPPET_MAX_CHARS - 3).trimEnd()}...`
    : snippet
}

/**
 * Normalizes one Exa result to the core's item shape.
 *
 * @param entry - One entry of Exa's `results` array.
 * @returns The item, or `null` when the entry has no URL (nothing to link to).
 */
const toResultItem = (entry: unknown): WebSearchResultItem | null => {
  if (!isRecord(entry)) return null
  const url = textOf(entry.url)
  if (!url) return null
  const description = describeResult(entry)
  return {
    title: textOf(entry.title) || url,
    url,
    ...(description ? { description } : {}),
  }
}

/**
 * Resolves and validates the API base URL — config first, then `EXA_BASE_URL`
 * (read now, never cached), then {@link EXA_DEFAULT_BASE_URL}.
 *
 * The API key travels to this host, so it must be `https:` (plain `http:` is
 * allowed only for a loopback proxy). The value is never echoed in the error:
 * a URL can carry credentials.
 *
 * @param configured - `config.baseUrl`, if any.
 * @returns The base URL without a trailing slash.
 */
const resolveBaseUrl = (configured: string | undefined): string => {
  const raw = (configured || process.env.EXA_BASE_URL || EXA_DEFAULT_BASE_URL)
    .trim()
    .replace(/\/+$/, '')
  if (!URL.canParse(raw)) {
    throw new TypeError(
      `The Exa base URL (EXA_BASE_URL or createProvider({ baseUrl })) is not an absolute URL. Use ${EXA_DEFAULT_BASE_URL} or the https URL of your proxy.`,
    )
  }
  const url = new URL(raw)
  const loopback =
    url.hostname === 'localhost' || url.hostname === '127.0.0.1' || url.hostname === '[::1]'
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) {
    throw new TypeError(
      `The Exa base URL (EXA_BASE_URL or createProvider({ baseUrl })) must use https: the API key is sent to it. Use ${EXA_DEFAULT_BASE_URL} or the https URL of your proxy.`,
    )
  }
  return raw
}

/**
 * Names a failure for `bond.failure` telemetry: a stable class, never content.
 *
 * @param error - The thrown value.
 * @returns `ExaHttp<status>`, `ExaInvalidResponse`, `ExaTimeout` or `ExaNetworkError`.
 */
const failureName = (error: unknown): string => {
  if (error instanceof ExaApiError) {
    return error.status >= 200 && error.status < 300
      ? 'ExaInvalidResponse'
      : `ExaHttp${error.status}`
  }
  const name = isRecord(error) && typeof error.name === 'string' ? error.name : ''
  return name === 'TimeoutError' ? 'ExaTimeout' : 'ExaNetworkError'
}

/**
 * Web search provider backed by the Exa Search API.
 *
 * Nothing is read up front: the API key and base URL are resolved from the
 * config or the environment on every `search()`.
 */
export class ExaWebSearchProvider implements WebSearchProvider {
  readonly name = 'exa'

  private readonly config: ExaWebSearchConfig

  /**
   * Create the provider.
   *
   * @param config - Options; the key and base URL fall back to env vars read per search.
   */
  constructor(config: ExaWebSearchConfig = {}) {
    this.config = { ...config }
  }

  /**
   * Search the web.
   *
   * @param query - The search query (1–400 characters).
   * @param options - Count (clamped to 1–20) and a two-letter country code;
   *   `searchLang` is not sent (Exa has no language parameter).
   * @returns Results in Exa's relevance order.
   * @throws {TypeError} When the query is empty or the base URL is invalid.
   * @throws {RangeError} When the query is over 400 characters or the country is not a two-letter code.
   * @throws {ExaApiError} When Exa refuses the request or returns an unusable body.
   */
  async search(query: string, options?: WebSearchOptions): Promise<WebSearchResult> {
    if (typeof query !== 'string' || query.trim().length === 0) {
      throw new TypeError('"query" must be non-empty text.')
    }
    if (query.length > MAX_QUERY_CHARS) {
      throw new RangeError(
        `The query is ${query.length} characters; the limit is ${MAX_QUERY_CHARS}.`,
      )
    }

    const requested = options?.count ?? this.config.count ?? DEFAULT_COUNT
    const numResults = Number.isFinite(requested)
      ? Math.max(1, Math.min(MAX_COUNT, Math.trunc(requested)))
      : DEFAULT_COUNT
    const country = (options?.country ?? this.config.country ?? '').trim()
    if (country && !/^[A-Za-z]{2}$/.test(country)) {
      throw new RangeError(
        `"country" must be a two-letter ISO 3166-1 code such as "us"; got "${country.slice(0, 20)}".`,
      )
    }
    const type: ExaSearchType = this.config.searchType ?? 'auto'
    const body: ExaSearchRequestBody = {
      query,
      numResults,
      type,
      contents:
        this.config.snippet === 'text'
          ? { text: { maxCharacters: SNIPPET_MAX_CHARS } }
          : { highlights: { maxCharacters: SNIPPET_MAX_CHARS } },
      ...(country ? { userLocation: country.toUpperCase() } : {}),
    }

    const apiKey = this.config.apiKey || process.env.EXA_API_KEY
    if (!apiKey) {
      // Tagged config-missing error → clean 503 + 'config.notConfigured'
      // instead of an opaque Exa 401 from an unauthenticated request.
      throw configNotConfiguredError('EXA_API_KEY', 'web search')
    }
    const baseUrl = resolveBaseUrl(this.config.baseUrl)
    const timeoutMs =
      this.config.timeoutMs ?? (type.startsWith('deep') ? DEEP_TIMEOUT_MS : DEFAULT_TIMEOUT_MS)

    try {
      const response = await fetch(`${baseUrl}/search`, {
        method: 'POST',
        redirect: 'error',
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/json',
          'x-api-key': apiKey,
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      })
      const text = await response.text()
      const parsed = parseJson(text)
      if (!response.ok) {
        throw new ExaApiError(response.status, toErrorBody(parsed), text)
      }
      if (!isRecord(parsed) || !Array.isArray(parsed.results)) {
        throw new ExaApiError(
          response.status,
          undefined,
          'the response was not a JSON object with a results array',
        )
      }
      const results = parsed.results
        .map(toResultItem)
        .filter((item): item is WebSearchResultItem => item !== null)
      return { query, results }
    } catch (error) {
      trackBondFailure({
        bond: BOND_ID,
        operation: 'search',
        error: { name: failureName(error) },
        ...(error instanceof ExaApiError && error.code ? { detail: error.code } : {}),
      })
      throw error
    }
  }
}

/**
 * Create an Exa web search provider.
 *
 * @param config - Options; the key and base URL fall back to env vars read per search.
 * @returns A `WebSearchProvider` backed by the Exa Search API.
 */
export function createProvider(config?: ExaWebSearchConfig): WebSearchProvider {
  return new ExaWebSearchProvider(config)
}

/**
 * The provider implementation (wire with `setProvider`). Reads `EXA_API_KEY`
 * and `EXA_BASE_URL` on every search, so it is safe to import before secrets
 * are resolved.
 */
export const provider: WebSearchProvider = createProvider()
