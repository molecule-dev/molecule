/**
 * Tavily Search implementation of WebSearchProvider.
 *
 * Calls Tavily's search endpoint (`POST /search`) with the account's API key
 * in the `Authorization` header and maps `results[]` into the core's result
 * shape. Every setting is read when a search runs, never at import time.
 *
 * @module
 */

// Side-effect import: registers this bond's secret definitions so the
// runtime registry is populated even when provider.js is imported directly
// (not through the package barrel).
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
  TavilyErrorCode,
  TavilyWebSearchAnswerResult,
  TavilyWebSearchConfig,
} from './types.js'

/** Tavily's REST API base URL. Override with `TAVILY_BASE_URL` or `createProvider({ baseUrl })`. */
export const TAVILY_DEFAULT_BASE_URL = 'https://api.tavily.com'

/** The core's query bound. */
const MAX_QUERY_CHARS = 400

/** Tavily accepts at most 20 results per search. */
const MAX_COUNT = 20

/** Result count when neither the call nor the config names one. */
const DEFAULT_COUNT = 5

/** Per-request timeout when the config names none. */
const DEFAULT_TIMEOUT_MS = 15_000

/** Capability id reported to `trackBondFailure`. */
const BOND_ID = 'web-search-tavily'

/** Hosts a plain-`http:` base URL may point at (a local proxy or mock). */
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]'])

/**
 * A failed call to the Tavily API: an HTTP error, a malformed success body,
 * a timeout or a network failure.
 *
 * `status` is Tavily's HTTP status (0 when no response arrived), `code` a
 * stable classification, and `body` the parsed JSON error body when there
 * was one (Tavily answers `{ "detail": { "error": "…" } }`). Deliberately
 * NOT tagged with `statusCode` / `errorKey`: Tavily's status describes OUR
 * request to Tavily (a 401 is the server's key, a 432 the account's plan),
 * not the caller's request to the app, so the API middleware must fall
 * through to its generic 500 rather than echo it.
 */
export class TavilyApiError extends Error {
  /** HTTP status of the Tavily response (0 when the request never completed). */
  readonly status: number
  /** Stable classification of the failure. */
  readonly code: TavilyErrorCode
  /** The parsed JSON body of the failed response, when it was JSON. */
  readonly body: unknown

  /**
   * Create the error.
   *
   * @param message - Human-readable message.
   * @param options - Failure details.
   * @param options.status - HTTP status (0 when no response arrived).
   * @param options.code - Stable classification.
   * @param options.body - Parsed JSON response body, when there was one.
   * @param options.cause - The underlying error (timeouts and network failures).
   */
  constructor(
    message: string,
    options: { status: number; code: TavilyErrorCode; body?: unknown; cause?: unknown },
  ) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause })
    this.name = 'TavilyApiError'
    this.status = options.status
    this.code = options.code
    this.body = options.body
  }
}

/**
 * Whether a value is a non-null, non-array object (a JSON object on the wire).
 *
 * @param value - The value to test.
 * @returns `true` for a plain object.
 */
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/**
 * Parse a response body as JSON, tolerating an empty or non-JSON body.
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
    // reported by the caller from the raw text, so there is nothing to log.
    return undefined
  }
}

/**
 * Read Tavily's human-readable message out of an error body.
 *
 * @param parsed - The parsed error body.
 * @returns The message, or `undefined` when the body carries none.
 */
const vendorMessage = (parsed: unknown): string | undefined => {
  if (!isRecord(parsed)) return undefined
  const { detail } = parsed
  if (isRecord(detail) && typeof detail.error === 'string' && detail.error) return detail.error
  if (typeof detail === 'string' && detail) return detail
  if (Array.isArray(detail)) {
    const messages = detail.flatMap((item) =>
      isRecord(item) && typeof item.msg === 'string' && item.msg ? [item.msg] : [],
    )
    if (messages.length > 0) return messages.join('; ')
  }
  if (typeof parsed.error === 'string' && parsed.error) return parsed.error
  if (typeof parsed.message === 'string' && parsed.message) return parsed.message
  return undefined
}

/**
 * Classify an HTTP error status.
 *
 * @param status - The HTTP status of a non-2xx response.
 * @returns The stable error code.
 */
const codeForStatus = (status: number): TavilyErrorCode => {
  if (status === 400 || status === 422) return 'bad_request'
  if (status === 401) return 'unauthorized'
  if (status === 403) return 'forbidden'
  if (status === 429) return 'rate_limited'
  if (status === 432) return 'plan_limit_exceeded'
  if (status === 433) return 'pay_as_you_go_limit_exceeded'
  if (status >= 500) return 'server_error'
  return 'http_error'
}

/**
 * Build the error for a non-2xx response.
 *
 * @param status - HTTP status.
 * @param parsed - The parsed body, if it was JSON.
 * @param text - The raw body text.
 * @returns The error.
 */
const httpError = (status: number, parsed: unknown, text: string): TavilyApiError => {
  const code = codeForStatus(status)
  const detail = vendorMessage(parsed) ?? (text.trim().slice(0, 200) || 'no response body')
  return new TavilyApiError(`Tavily API error ${status} (${code}): ${detail}`, {
    status,
    code,
    body: parsed,
  })
}

/**
 * Build the error for a request that produced no usable response.
 *
 * @param error - What `fetch` or the body read threw.
 * @param timeoutMs - The timeout in force, for the message.
 * @returns The error.
 */
const transportError = (error: unknown, timeoutMs: number): TavilyApiError => {
  const name = isRecord(error) && typeof error.name === 'string' ? error.name : ''
  if (name === 'TimeoutError') {
    return new TavilyApiError(`Tavily did not respond within ${timeoutMs} ms.`, {
      status: 0,
      code: 'timeout',
      cause: error,
    })
  }
  const reason = error instanceof Error ? error.message : String(error)
  return new TavilyApiError(`Tavily request failed before a response: ${reason}`, {
    status: 0,
    code: 'network_error',
    cause: error,
  })
}

/**
 * The class-stable error name reported to telemetry. Only the status/code goes
 * out — never the message, which can carry upstream body text.
 *
 * @param error - The failure.
 * @returns A name such as `TavilyHttp401` or `TavilyTimeout`.
 */
const telemetryName = (error: TavilyApiError): string => {
  if (error.status > 0 && error.code !== 'invalid_response') return `TavilyHttp${error.status}`
  if (error.code === 'timeout') return 'TavilyTimeout'
  if (error.code === 'invalid_response') return 'TavilyInvalidResponse'
  return 'TavilyNetworkError'
}

/**
 * Whether a string is an absolute `http:` / `https:` URL — anything else
 * (`javascript:`, `data:`, relative paths) is unsafe to hand to a UI as a link.
 *
 * @param value - The URL text.
 * @returns `true` for a web URL.
 */
const isWebUrl = (value: string): boolean => {
  try {
    const { protocol } = new URL(value)
    return protocol === 'http:' || protocol === 'https:'
  } catch (_error) {
    // Intentional: an unparseable URL is simply not a web URL.
    return false
  }
}

/**
 * Normalize one Tavily result, discarding anything malformed.
 *
 * @param entry - One element of Tavily's `results` array.
 * @returns The core result item, or `undefined` when the entry is unusable.
 */
const toResultItem = (entry: unknown): WebSearchResultItem | undefined => {
  if (!isRecord(entry) || typeof entry.url !== 'string' || !isWebUrl(entry.url)) return undefined
  const title = typeof entry.title === 'string' ? entry.title.trim() : ''
  const content = typeof entry.content === 'string' ? entry.content.trim() : ''
  return { title, url: entry.url, ...(content ? { description: content } : {}) }
}

/**
 * Web search provider backed by the Tavily Search API.
 */
export class TavilyWebSearchProvider implements WebSearchProvider {
  readonly name = 'tavily'

  private readonly config: TavilyWebSearchConfig

  /**
   * Create the provider. Nothing is read from the environment here.
   *
   * @param config - Options; unset fields fall back to env vars and defaults on each search.
   */
  constructor(config: TavilyWebSearchConfig = {}) {
    this.config = { ...config }
  }

  /**
   * Search the web.
   *
   * @param query - The search query (1–400 characters).
   * @param options - `count` (clamped to 1–20). `country` and `searchLang` are not sent: Tavily takes neither in the core's form.
   * @returns Results in Tavily's relevance order.
   */
  async search(query: string, options?: WebSearchOptions): Promise<WebSearchResult> {
    const { query: executed, results } = await this.run(query, options, false, 'search')
    return { query: executed, results }
  }

  /**
   * Search the web and ask Tavily for a short generated answer as well.
   *
   * @param query - The search query (1–400 characters).
   * @param options - `count` (clamped to 1–20), as for {@link TavilyWebSearchProvider.search}.
   * @returns The results plus `answer` when Tavily returned one.
   */
  async searchWithAnswer(
    query: string,
    options?: WebSearchOptions,
  ): Promise<TavilyWebSearchAnswerResult> {
    return this.run(query, options, true, 'search-with-answer')
  }

  /**
   * Validate, send one search request and normalize the response.
   *
   * @param query - The search query.
   * @param options - Per-call options.
   * @param includeAnswer - Whether to request Tavily's generated answer.
   * @param operation - Operation name reported to telemetry.
   * @returns The normalized result (with `answer` only when requested and returned).
   */
  private async run(
    query: string,
    options: WebSearchOptions | undefined,
    includeAnswer: boolean,
    operation: string,
  ): Promise<TavilyWebSearchAnswerResult> {
    if (typeof query !== 'string' || query.trim().length === 0) {
      throw new TypeError('"query" must be non-empty text.')
    }
    if (query.length > MAX_QUERY_CHARS) {
      throw new RangeError(
        `The query is ${query.length} characters; the limit is ${MAX_QUERY_CHARS}. Truncate or split it before searching.`,
      )
    }
    const apiKey = this.config.apiKey || process.env.TAVILY_API_KEY
    if (!apiKey) {
      // Tagged config-missing error → clean 503 + 'config.notConfigured'
      // instead of an opaque Tavily 401 from an unauthenticated request.
      throw configNotConfiguredError('TAVILY_API_KEY', 'web search')
    }
    const baseUrl = this.resolveBaseUrl()
    const count = this.resolveCount(options?.count)
    const timeoutMs = this.config.timeoutMs ?? DEFAULT_TIMEOUT_MS

    const fail = (error: TavilyApiError): TavilyApiError => {
      trackBondFailure({
        bond: BOND_ID,
        operation,
        error: { name: telemetryName(error) },
        detail: error.code,
      })
      return error
    }

    let status: number
    let ok: boolean
    let text: string
    try {
      const response = await fetch(`${baseUrl}/search`, {
        method: 'POST',
        redirect: 'error',
        headers: {
          Accept: 'application/json',
          Authorization: `Bearer ${apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          query,
          max_results: count,
          search_depth: this.config.searchDepth ?? 'basic',
          topic: this.config.topic ?? 'general',
          include_answer: includeAnswer,
        }),
        signal: AbortSignal.timeout(timeoutMs),
      })
      status = response.status
      ok = response.ok
      // Inside the try: the body stream can time out or reset too.
      text = await response.text()
    } catch (error) {
      throw fail(transportError(error, timeoutMs))
    }

    const parsed = parseJson(text)
    if (!ok) throw fail(httpError(status, parsed, text))
    if (!isRecord(parsed)) {
      throw fail(
        new TavilyApiError(`Tavily returned ${status} without a JSON object body.`, {
          status,
          code: 'invalid_response',
        }),
      )
    }

    const results = (Array.isArray(parsed.results) ? parsed.results : [])
      .flatMap((entry: unknown) => {
        const item = toResultItem(entry)
        return item ? [item] : []
      })
      .slice(0, count)
    const executed = typeof parsed.query === 'string' && parsed.query.trim() ? parsed.query : query
    const answer =
      includeAnswer && typeof parsed.answer === 'string' && parsed.answer.trim()
        ? parsed.answer.trim()
        : undefined
    return { query: executed, results, ...(answer ? { answer } : {}) }
  }

  /**
   * Resolve the base URL for this call: config, then `TAVILY_BASE_URL`, then
   * Tavily's own. Refuses anything that would send the key in cleartext.
   *
   * @returns The base URL without a trailing slash.
   */
  private resolveBaseUrl(): string {
    const raw = this.config.baseUrl || process.env.TAVILY_BASE_URL || TAVILY_DEFAULT_BASE_URL
    // `canParse` rather than catching `new URL()`: Node's parse error carries the
    // raw input, which may embed credentials, so it must not become a `cause`.
    if (!URL.canParse(raw)) {
      throw new TypeError(
        'The Tavily base URL (createProvider({ baseUrl }) or TAVILY_BASE_URL) is not a valid absolute URL.',
      )
    }
    const url = new URL(raw)
    const secure =
      url.protocol === 'https:' || (url.protocol === 'http:' && LOOPBACK_HOSTS.has(url.hostname))
    if (!secure) {
      throw new TypeError(
        'The Tavily base URL (createProvider({ baseUrl }) or TAVILY_BASE_URL) must use https: (plain http: is accepted only for localhost) — the API key travels in the Authorization header.',
      )
    }
    return raw.replace(/\/+$/, '')
  }

  /**
   * Resolve the result count for this call.
   *
   * @param requested - The per-call count, if any.
   * @returns An integer in 1–20.
   */
  private resolveCount(requested: number | undefined): number {
    const value = requested ?? this.config.count ?? DEFAULT_COUNT
    const whole = Number.isFinite(value) ? Math.trunc(value) : DEFAULT_COUNT
    return Math.min(MAX_COUNT, Math.max(1, whole))
  }
}

/**
 * Create a Tavily web search provider.
 *
 * @param config - Options; unset fields fall back to env vars and defaults on each search.
 * @returns A `WebSearchProvider` backed by the Tavily Search API, with `searchWithAnswer` as well.
 */
export function createProvider(config?: TavilyWebSearchConfig): TavilyWebSearchProvider {
  return new TavilyWebSearchProvider(config)
}

/**
 * The provider implementation (wire with `setProvider`). Reads
 * `TAVILY_API_KEY` / `TAVILY_BASE_URL` on every search, so importing it
 * before secrets resolve is safe.
 */
export const provider: TavilyWebSearchProvider = createProvider()
