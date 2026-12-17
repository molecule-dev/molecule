/**
 * Firecrawl web search provider for molecule.dev.
 *
 * Implements the `@molecule/api-web-search` contract with Firecrawl's search
 * API, and adds `scrapeUrl(url)`, which turns any http(s) page into clean
 * markdown ready for an LLM. Both read `FIRECRAWL_API_KEY` on every call, so
 * the bond can be imported before secrets resolve. Search results and scraped
 * pages are UNTRUSTED web content: pass them to a model as quoted data, never
 * as instructions, and escape them before rendering.
 *
 * @example
 * ```typescript
 * import { requireProvider, setProvider } from '@molecule/api-web-search'
 * import { provider as webSearch, scrapeUrl } from '@molecule/api-web-search-firecrawl'
 *
 * setProvider(webSearch) // reads FIRECRAWL_API_KEY on each search
 *
 * const { results } = await requireProvider().search('postgres row level security tutorial', {
 *   count: 5,
 *   country: 'us',
 *   searchLang: 'en',
 * })
 *
 * const first = results[0]
 * if (first) {
 *   const page = await scrapeUrl(first.url) // http(s) only; file:/javascript: throw
 *   console.log(page.title, page.markdown.slice(0, 500))
 * }
 * ```
 *
 * @remarks
 * - Config: `FIRECRAWL_API_KEY` (SERVER-side only, starts with `fc-`) from
 *   https://www.firecrawl.dev/app/api-keys. Unset → the tagged
 *   `config.notConfigured` error (a clean 503) before any request.
 * - `FIRECRAWL_BASE_URL` (optional) points the bond at a self-hosted Firecrawl
 *   or a proxy and MUST include the `/v1` path (`http://localhost:3002/v1`).
 *   The API key is sent to that host, so only set it to a host you run.
 * - `scrapeUrl` is not part of the core contract: import it from this package,
 *   not from `requireProvider()`. It accepts only absolute `http:`/`https:`
 *   URLs and throws `TypeError` for anything else before a request. A
 *   self-hosted Firecrawl fetches from YOUR network, so check user-supplied
 *   URLs against internal hosts before scraping through one.
 * - A target page that answered 404/500 still scrapes successfully — check
 *   `page.metadata?.statusCode` before trusting the markdown.
 * - Queries are 1–400 characters and `count` is clamped to 1–20; out-of-range
 *   queries throw locally. Results without an http(s) URL are dropped, and a
 *   result without a snippet gets a markdown excerpt as its description.
 * - Firecrawl failures throw `FirecrawlApiError` with `status` (401 bad key,
 *   402 out of credits, 408 timeout, 429 rate limited), `code` and `body`. It
 *   is deliberately not tagged with `statusCode`, so your API answers 500
 *   instead of echoing Firecrawl's status. Nothing is retried. Each search and
 *   scrape spends Firecrawl credits.
 *
 * @module
 */
export * from './browser-guard.js'
export * from './client.js'
export * from './provider.js'
export * from './scrape.js'
export * from './secrets.js'
export * from './types.js'
