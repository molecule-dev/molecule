/**
 * Firecrawl implementation of WebSearchProvider.
 *
 * Calls Firecrawl's search endpoint (`POST /v1/search`) with the account's API
 * key and maps `data[]` into the core's result shape. The key and base URL are
 * read on every call, so a key a secrets bond resolves after import is used.
 *
 * @module
 */

import type {
  WebSearchOptions,
  WebSearchProvider,
  WebSearchResult,
  WebSearchResultItem,
} from '@molecule/api-web-search'

import {
  firecrawlPost,
  firstString,
  isHttpUrl,
  isRecord,
  resolveApiKey,
  resolveBaseUrl,
} from './request.js'
import type { FirecrawlWebSearchConfig } from './types.js'

/** The core's query bound. */
const MAX_QUERY_CHARS = 400

/** The core's result-count bound. */
const MAX_COUNT = 20

/** Firecrawl's own default result count. */
const DEFAULT_COUNT = 5

/** Default per-request timeout for a search. */
const DEFAULT_SEARCH_TIMEOUT_MS = 30_000

/** The longest markdown excerpt used as a description when a result has none. */
const MAX_EXCERPT_CHARS = 300

/**
 * Clamps a requested result count to 1–20, falling back to the default for a
 * missing or non-finite value.
 *
 * @param count - The requested count.
 * @returns An integer in 1–20.
 */
function clampCount(count: number | undefined): number {
  if (count === undefined || !Number.isFinite(count)) return DEFAULT_COUNT
  return Math.max(1, Math.min(MAX_COUNT, Math.trunc(count)))
}

/**
 * Maps one Firecrawl search hit to a core result item, dropping hits without
 * an http(s) URL (a `javascript:` link must never reach a rendered `href`).
 *
 * @param hit - One element of Firecrawl's `data` array.
 * @returns The result item, or `null` when the hit has no usable URL.
 */
function toResultItem(hit: unknown): WebSearchResultItem | null {
  if (!isRecord(hit)) return null
  const metadata = isRecord(hit.metadata) ? hit.metadata : {}
  const url = firstString(hit.url) ?? firstString(metadata.sourceURL)
  if (!isHttpUrl(url)) return null
  const markdown = firstString(hit.markdown)
  const description =
    firstString(hit.description) ??
    firstString(metadata.description) ??
    (markdown ? markdown.replace(/\s+/g, ' ').slice(0, MAX_EXCERPT_CHARS) : undefined)
  return {
    title: firstString(hit.title) ?? firstString(metadata.title) ?? url,
    url,
    ...(description ? { description } : {}),
  }
}

/**
 * Web search provider backed by the Firecrawl search API.
 */
export class FirecrawlWebSearchProvider implements WebSearchProvider {
  readonly name = 'firecrawl'

  private readonly config: FirecrawlWebSearchConfig

  /**
   * Create the provider. Nothing is read from the environment here: the key
   * and base URL are resolved on every search.
   *
   * @param config - Optional overrides; each falls back to an env var or default.
   */
  constructor(config: FirecrawlWebSearchConfig = {}) {
    this.config = { ...config }
  }

  /**
   * Search the web. Throws `TypeError`/`RangeError` for an empty or oversized
   * query, the tagged `config.notConfigured` error when `FIRECRAWL_API_KEY` is
   * unset, and `FirecrawlApiError` when Firecrawl refuses the request.
   *
   * @param query - The search query, 1–400 characters.
   * @param options - Count (clamped to 1–20) and localization hints.
   * @returns Results in Firecrawl's relevance order.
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
    const apiKey = resolveApiKey(this.config.apiKey, 'web search')
    const baseUrl = resolveBaseUrl(this.config.baseUrl)

    const lang = options?.searchLang ?? this.config.searchLang
    const country = options?.country ?? this.config.country
    const data = await firecrawlPost({
      operation: 'search',
      path: '/search',
      body: {
        query,
        limit: clampCount(options?.count ?? this.config.count),
        ...(lang ? { lang } : {}),
        ...(country ? { country } : {}),
      },
      apiKey,
      baseUrl,
      timeoutMs: this.config.timeoutMs ?? DEFAULT_SEARCH_TIMEOUT_MS,
    })

    const hits = Array.isArray(data.data) ? data.data : []
    const results = hits
      .map(toResultItem)
      .filter((item): item is WebSearchResultItem => item !== null)
    return { query, results }
  }
}

/**
 * Create a Firecrawl web search provider.
 *
 * @param config - Optional overrides; each falls back to an env var or default.
 * @returns A `WebSearchProvider` backed by the Firecrawl search API.
 */
export function createProvider(config?: FirecrawlWebSearchConfig): WebSearchProvider {
  return new FirecrawlWebSearchProvider(config)
}

/**
 * The provider implementation (wire with `setProvider`). Safe to import before
 * secrets resolve: `FIRECRAWL_API_KEY` and `FIRECRAWL_BASE_URL` are read on
 * each search, never at import time.
 */
export const provider: WebSearchProvider = createProvider()
