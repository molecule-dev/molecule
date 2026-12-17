/**
 * Configuration and result types for the Firecrawl web search provider.
 *
 * @module
 */

/**
 * Options for {@link createProvider}. Every field falls back to an env var or
 * a documented default, read on each call (never cached at import time).
 */
export interface FirecrawlWebSearchConfig {
  /**
   * The Firecrawl API key (`fc-...`). Defaults to `FIRECRAWL_API_KEY`, read on
   * every search.
   */
  apiKey?: string
  /**
   * API base URL including the `/v1` path. Defaults to `FIRECRAWL_BASE_URL`,
   * then `https://api.firecrawl.dev/v1`.
   */
  baseUrl?: string
  /** Per-request timeout in milliseconds. Default 30000. */
  timeoutMs?: number
  /** Default result count (1–20) when a call passes none. Default 5. */
  count?: number
  /** Default country code, e.g. `us`. Firecrawl uses `us` when unset. */
  country?: string
  /** Default search language, e.g. `en`. Firecrawl uses `en` when unset. */
  searchLang?: string
}

/**
 * Options for {@link scrapeUrl}.
 */
export interface FirecrawlScrapeOptions {
  /** Also return the page's cleaned HTML in `html`. Default `false` (markdown only). */
  includeHtml?: boolean
  /**
   * Strip navigation, headers and footers, keeping the main content. Firecrawl
   * defaults to `true`.
   */
  onlyMainContent?: boolean
  /** Milliseconds Firecrawl waits for the page to render before reading it. */
  waitForMs?: number
  /** Per-request timeout in milliseconds. Default 60000. */
  timeoutMs?: number
  /** The Firecrawl API key. Defaults to `FIRECRAWL_API_KEY`, read on every call. */
  apiKey?: string
  /**
   * API base URL including the `/v1` path. Defaults to `FIRECRAWL_BASE_URL`,
   * then `https://api.firecrawl.dev/v1`.
   */
  baseUrl?: string
}

/**
 * Page metadata Firecrawl reports for a scrape. Known fields are typed; any
 * other `<meta>` tag the page declares (Open Graph, Twitter, …) is kept as
 * Firecrawl returned it.
 */
export interface FirecrawlScrapeMetadata {
  /** The page `<title>`. */
  title?: string | string[]
  /** The page's meta description. */
  description?: string | string[]
  /** The page language, e.g. `en`. */
  language?: string | string[]
  /** The URL Firecrawl was asked to scrape. */
  sourceURL?: string
  /** The final URL after redirects, when Firecrawl reports one. */
  url?: string
  /** The HTTP status the target page answered with (a 404 page still scrapes). */
  statusCode?: number
  /** Why the target page failed to load, when it did. */
  error?: string
  /** Any other metadata Firecrawl extracted from the page. */
  [key: string]: unknown
}

/**
 * One page scraped by {@link scrapeUrl}.
 */
export interface FirecrawlScrapeResult {
  /** The page URL (the final URL after redirects when Firecrawl reports one). */
  url: string
  /** The page title, or an empty string when the page has none. */
  title: string
  /** The page content as clean markdown (empty when the page had no text). */
  markdown: string
  /** The cleaned HTML, only when `includeHtml` was set. */
  html?: string
  /** The page metadata, when Firecrawl returned any. */
  metadata?: FirecrawlScrapeMetadata
}

/**
 * The error body Firecrawl returns with a failed request.
 */
export interface FirecrawlErrorBody {
  /** Always `false` on an error body. */
  success?: boolean
  /** Human-readable reason. */
  error?: string
  /** Machine-readable error code, when Firecrawl sends one. */
  code?: string
  /** Extra validation detail, when Firecrawl sends it. */
  details?: unknown
}

/** Environment variables this provider reads. */
export interface ProcessEnv {
  /** The Firecrawl API key (required). */
  FIRECRAWL_API_KEY?: string
  /** API base URL including `/v1` (optional; for self-hosted Firecrawl or a proxy). */
  FIRECRAWL_BASE_URL?: string
}
