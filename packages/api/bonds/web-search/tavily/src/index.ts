/**
 * Tavily Search web search provider for molecule.dev.
 *
 * Implements the `@molecule/api-web-search` contract with the Tavily Search
 * API — a search API built for LLM agents whose snippets are extracts of each
 * page chosen for relevance to the query. The free plan includes monthly API
 * credits; a `basic` search costs 1 credit and an `advanced` one 2.
 *
 * @example
 * ```typescript
 * import { requireProvider, setProvider } from '@molecule/api-web-search'
 * import { createProvider, provider as webSearch } from '@molecule/api-web-search-tavily'
 *
 * setProvider(webSearch) // reads TAVILY_API_KEY on each search
 *
 * const { results } = await requireProvider().search('postgres row level security tutorial', {
 *   count: 5,
 * })
 * for (const r of results) {
 *   console.log(r.title, r.url, r.description)
 * }
 *
 * // Tavily-only extra: the same search plus a short generated answer.
 * const { answer } = await webSearch.searchWithAnswer('what does postgres row level security do')
 * console.log(answer)
 *
 * // Recent news, deeper extraction (2 credits per search).
 * const news = createProvider({ topic: 'news', searchDepth: 'advanced' })
 * const latest = await news.search('postgres release', { count: 10 })
 * console.log(latest.results.length)
 * ```
 *
 * @remarks
 * - Config: `TAVILY_API_KEY` (SERVER-side only) — the key from
 *   https://app.tavily.com (starts with `tvly-`). It is read on every search,
 *   so a secrets bond that resolves after import still works; when it is
 *   missing the search throws `configNotConfiguredError` (503,
 *   `config.notConfigured`) before any request. Optional `TAVILY_BASE_URL`
 *   points at your own proxy or a local mock; it must be `https:` (plain
 *   `http:` only for localhost) because the key travels with every request.
 * - The key goes ONLY in the `Authorization: Bearer` header. Tavily also
 *   accepts an `api_key` field in the JSON body — don't move it there, request
 *   bodies end up in logs.
 * - Queries are capped at 400 characters and `count` is clamped to 1–20
 *   (Tavily's `max_results` cap, default 5). An empty or oversized query
 *   throws `TypeError` / `RangeError` locally before any request.
 * - **`country` and `searchLang` are ignored.** Tavily's `country` takes full
 *   English country names rather than the core's two-letter codes, and it has
 *   no language parameter: write the query in the language you want results in.
 * - `description` is Tavily's query-relevant extract of the page (its
 *   `content` field), not the page's meta description, and can run to several
 *   sentences. Entries without an `http:`/`https:` URL are dropped.
 * - Errors are `TavilyApiError` with `status` (0 when no response arrived),
 *   `code` (`unauthorized` 401, `rate_limited` 429, `plan_limit_exceeded` 432,
 *   `pay_as_you_go_limit_exceeded` 433, `server_error`, `timeout`,
 *   `network_error`, `invalid_response`) and `body`. They carry no
 *   `statusCode`, so API middleware answers 500 instead of echoing Tavily's
 *   status to your users. Each one is reported through `trackBondFailure`
 *   (status and code only, never the query). Nothing is retried and
 *   redirects are refused.
 * - **Results and answers are untrusted content.** Titles, snippets and the
 *   generated `answer` come from the open web and can carry prompt-injection
 *   text; escape before rendering and treat them as data, never as instructions.
 * - No Tavily account? `@molecule/api-web-search-molecule` exposes the same
 *   contract through molecule.dev, billed to the molecule project.
 *
 * @module
 */
export * from './browser-guard.js'
export * from './provider.js'
export * from './secrets.js'
export * from './types.js'
