/**
 * Exa Search web search provider for molecule.dev.
 *
 * Implements the `@molecule/api-web-search` contract with the Exa Search API
 * (`POST https://api.exa.ai/search`) — a search engine built for agents that
 * returns query-relevant excerpts ("highlights") from each page, used here as
 * each result's `description`. Exa bills the account per request. The bond is
 * SERVER-ONLY and needs `EXA_API_KEY` in the API's environment.
 *
 * @example
 * ```typescript
 * import { requireProvider, setProvider } from '@molecule/api-web-search'
 * import { provider as webSearch } from '@molecule/api-web-search-exa'
 *
 * setProvider(webSearch) // reads EXA_API_KEY on every search, never at import
 *
 * const { results } = await requireProvider().search('postgres row level security tutorial', {
 *   count: 5,
 *   country: 'us',
 * })
 * for (const r of results) {
 *   console.log(r.title, r.url, r.description ?? '')
 * }
 * ```
 *
 * @remarks
 * - Config: `EXA_API_KEY` (SERVER-side only, required) from
 *   https://dashboard.exa.ai/api-keys, sent as the `x-api-key` header. A
 *   missing key throws `configNotConfiguredError` (503
 *   `config.notConfigured`) before any request. Optional `EXA_BASE_URL`
 *   (default `https://api.exa.ai`) routes calls through a proxy: the key is
 *   sent there, so it must be `https:` (plain `http:` only for a loopback
 *   proxy). Redirects are refused (`redirect: 'error'`) so the key never
 *   follows one.
 * - `createProvider({ searchType })` picks Exa's mode: `auto` (default),
 *   `lite` (cheapest, fastest), or `deep-lite` / `deep` (multi-step research,
 *   seconds per query; the default timeout rises from 15 s to 60 s for them).
 *   `createProvider({ snippet: 'text' })` uses the start of the page text
 *   instead of highlights. Snippets are capped at 400 characters.
 * - Queries are capped at 400 characters and `count` is clamped to 1–20
 *   (Exa's own default is 10). `country` must be a two-letter code and is sent
 *   as Exa's `userLocation`. `searchLang` is NOT sent: Exa has no language
 *   parameter — write the query in the language you want results in.
 * - Results come back in Exa's order; entries without a URL are dropped and a
 *   missing title falls back to the URL. The returned `query` is the query you
 *   passed (Exa does not echo one).
 * - Errors: an empty or oversized query and a bad `country` throw
 *   `TypeError` / `RangeError` locally, before any request. Exa refusals throw
 *   `ExaApiError` with `status` (401 bad key, 402 out of credits, 429 rate
 *   limited, 400 bad parameters, 503 Exa over capacity) and `code` (Exa's
 *   error tag, e.g. `AUTHENTICATION_ERROR`, `RATE_LIMIT_ERROR`). It deliberately has no `statusCode`, so the API
 *   answers 500 instead of echoing Exa's status. Nothing is retried. Vendor
 *   and network failures emit `bond.failure` telemetry before rethrowing.
 * - **Results are untrusted content.** A title or snippet can contain
 *   prompt-injection text and a URL can point anywhere. Escape before
 *   rendering, and treat results as data, never as instructions.
 * - No Exa account? `@molecule/api-web-search-molecule` exposes the same
 *   contract through molecule.dev, billed to the molecule project.
 *
 * @module
 */
export * from './browser-guard.js'
export * from './provider.js'
export * from './secrets.js'
export * from './types.js'
