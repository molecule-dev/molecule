/**
 * Configuration and wire types for the Exa web search provider.
 *
 * @module
 */

/**
 * Exa search modes this bond accepts (`type` on `POST /search`).
 *
 * - `auto` (Exa's default) balances quality and latency.
 * - `lite` is the low-cost, low-latency mode for chat and autocomplete.
 * - `deep-lite` and `deep` run multi-step research and take seconds, not
 *   milliseconds — the provider raises its default timeout for them.
 */
export type ExaSearchType = 'auto' | 'lite' | 'deep-lite' | 'deep'

/**
 * Where each result's `description` comes from.
 *
 * - `highlights` (default): query-relevant excerpts Exa picks from the page.
 * - `text`: the start of the page's extracted text.
 */
export type ExaSnippetSource = 'highlights' | 'text'

/**
 * Options for {@link createProvider}. Every field is optional; the API key and
 * base URL fall back to `EXA_API_KEY` / `EXA_BASE_URL`, read on every search.
 */
export interface ExaWebSearchConfig {
  /**
   * The Exa API key. Defaults to `EXA_API_KEY`, read from the environment on
   * every search (never cached), so a key resolved after import is honored.
   */
  apiKey?: string
  /**
   * API base URL. Defaults to `EXA_BASE_URL`, then `https://api.exa.ai`.
   * The API key is sent to this host — point it only at a proxy you control.
   */
  baseUrl?: string
  /**
   * Per-request timeout in milliseconds. Default 15000, or 60000 when
   * `searchType` is `deep-lite` or `deep`.
   */
  timeoutMs?: number
  /** Default result count when a call passes none (clamped to 1–20). Default 5. */
  count?: number
  /** Default country code, e.g. `us`, sent to Exa as `userLocation`. */
  country?: string
  /** Exa search mode. Default `auto`. */
  searchType?: ExaSearchType
  /** Snippet source for each result's `description`. Default `highlights`. */
  snippet?: ExaSnippetSource
}

/**
 * The JSON body this bond sends to `POST /search`.
 */
export interface ExaSearchRequestBody {
  /** The search query. */
  query: string
  /** Result count, 1–20. */
  numResults: number
  /** Exa search mode. */
  type: ExaSearchType
  /** Snippet content to return with each result. */
  contents: { highlights: { maxCharacters: number } } | { text: { maxCharacters: number } }
  /** Two-letter ISO 3166-1 country code (upper case), when localized. */
  userLocation?: string
}

/**
 * Exa's standard error envelope (`{ requestId, error, tag }`).
 */
export interface ExaErrorBody {
  /** Exa's request id, useful when contacting Exa support. */
  requestId?: string
  /** Human-readable error message. */
  error?: string
  /** Machine-readable error tag (open-ended set). */
  tag?: string
}

/** Environment variables this provider reads. */
export interface ProcessEnv {
  /** Exa API key (required). */
  EXA_API_KEY?: string
  /** Optional Exa API base URL override. */
  EXA_BASE_URL?: string
}
