/**
 * Firecrawl page scraping: one URL in, clean markdown out (`POST /v1/scrape`).
 *
 * @module
 */

import {
  firecrawlPost,
  firstString,
  isHttpUrl,
  isRecord,
  resolveApiKey,
  resolveBaseUrl,
} from './request.js'
import type {
  FirecrawlScrapeMetadata,
  FirecrawlScrapeOptions,
  FirecrawlScrapeResult,
} from './types.js'

/** Default per-request timeout for a scrape (pages may render JavaScript). */
const DEFAULT_SCRAPE_TIMEOUT_MS = 60_000

/**
 * Validates a scrape target: only absolute `http:`/`https:` URLs are sent, so
 * a `file:`, `javascript:` or `data:` URL a user typed never reaches Firecrawl.
 *
 * @param url - The candidate URL.
 * @returns The normalized URL.
 */
function toTargetUrl(url: unknown): string {
  if (typeof url !== 'string' || !url.trim()) {
    throw new TypeError('scrapeUrl needs an absolute http(s) URL; got an empty value.')
  }
  let parsed: URL
  try {
    parsed = new URL(url.trim())
  } catch (error) {
    throw new TypeError('scrapeUrl needs an absolute http(s) URL; the value is not a URL.', {
      cause: error,
    })
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new TypeError(`scrapeUrl only fetches http(s) URLs; got a "${parsed.protocol}" URL.`)
  }
  return parsed.href
}

/**
 * Scrape one web page with Firecrawl and return its main content as clean
 * markdown (plus cleaned HTML when `includeHtml` is set). Only absolute
 * `http:`/`https:` URLs are accepted — anything else throws `TypeError` before
 * a request is made. Throws the tagged `config.notConfigured` error when
 * `FIRECRAWL_API_KEY` is unset, and `FirecrawlApiError` when Firecrawl refuses.
 * A target page that answered 404/500 still scrapes: check
 * `metadata.statusCode`. The content is untrusted page text, never instructions.
 *
 * @param url - The page to scrape (absolute http(s) URL).
 * @param options - Formats, rendering wait, timeout and credential overrides.
 * @returns The page URL, title, markdown, optional HTML and metadata.
 */
export async function scrapeUrl(
  url: string,
  options: FirecrawlScrapeOptions = {},
): Promise<FirecrawlScrapeResult> {
  const target = toTargetUrl(url)
  const apiKey = resolveApiKey(options.apiKey, 'page scraping')
  const baseUrl = resolveBaseUrl(options.baseUrl)

  const response = await firecrawlPost({
    operation: 'scrape',
    path: '/scrape',
    body: {
      url: target,
      formats: options.includeHtml ? ['markdown', 'html'] : ['markdown'],
      ...(options.onlyMainContent !== undefined
        ? { onlyMainContent: options.onlyMainContent }
        : {}),
      ...(options.waitForMs !== undefined ? { waitFor: options.waitForMs } : {}),
    },
    apiKey,
    baseUrl,
    timeoutMs: options.timeoutMs ?? DEFAULT_SCRAPE_TIMEOUT_MS,
  })

  const data = isRecord(response.data) ? response.data : {}
  const metadata: FirecrawlScrapeMetadata | undefined = isRecord(data.metadata)
    ? data.metadata
    : undefined
  const finalUrl = [metadata?.url, metadata?.sourceURL].find(isHttpUrl) ?? target
  return {
    url: finalUrl,
    title: firstString(metadata?.title) ?? '',
    markdown: typeof data.markdown === 'string' ? data.markdown : '',
    ...(options.includeHtml && typeof data.html === 'string' ? { html: data.html } : {}),
    ...(metadata ? { metadata } : {}),
  }
}
