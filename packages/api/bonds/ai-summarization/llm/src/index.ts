/**
 * Default (`llm`) AI summarization provider for molecule.dev.
 *
 * Turns a block of text into a concise summary over whatever LLM the app has
 * bonded. It has no vendor of its own: it composes the swappable `ai` chat
 * bond (`@molecule/api-ai`) with a summarizer system prompt built from the
 * requested format, length, and focus, so swapping the LLM swaps the summarizer.
 *
 * @example
 * ```typescript
 * import { createProvider as createOpenai } from '@molecule/api-ai-openai'
 * import {
 *   createFileSummaryCache,
 *   createProvider as createSummarizer,
 *   summarizeCached,
 * } from '@molecule/api-ai-summarization-llm'
 *
 * const apiKey = process.env.OPENAI_API_KEY?.trim()
 * const baseUrl = process.env.OPENAI_BASE_URL?.trim()
 * const online = Boolean(apiKey || baseUrl)
 * const summarizer = online
 *   ? createSummarizer({
 *       aiProvider: createOpenai({ apiKey: apiKey ?? '', ...(baseUrl ? { baseUrl } : {}) }),
 *     })
 *   : undefined
 * const cache = createFileSummaryCache('.cache/summaries.json')
 * const text = 'Long section prose to summarize.'
 * const res = await summarizeCached(
 *   { text, format: 'tldr', maxWords: 25 },
 *   { cache, summarizer, offline: !online, strictCap: true },
 * )
 * cache.save()
 * ```
 *
 * @example
 * ```typescript
 * import { setProvider as setAIProvider } from '@molecule/api-ai'
 * import { provider as openai } from '@molecule/api-ai-openai'
 * import { requireProvider, setProvider as setSummarizer } from '@molecule/api-ai-summarization'
 * import { provider as summarization } from '@molecule/api-ai-summarization-llm'
 *
 * // Wire any @molecule/api-ai-* chat provider, then bond the summarizer.
 * setAIProvider(openai)
 * setSummarizer(summarization)
 *
 * // Use anywhere after startup.
 * const { summary, usage } = await requireProvider().summarize({
 *   text: longArticle,
 *   format: 'bullets',
 *   maxLength: 60,
 *   focus: 'the financial impact',
 * })
 * ```
 *
 * @example
 * ```typescript
 * // A one-sentence TL;DR with a HARD word cap, cached across builds: e.g. a
 * // build step that summarizes each long section of each page using a locally
 * // constructed (injectable, non-global) provider so builds and tests never
 * // depend on process-wide singletons.
 * import { createProvider as createOpenai } from '@molecule/api-ai-openai'
 * import {
 *   countWords,
 *   createFileSummaryCache,
 *   createProvider as createSummarizer,
 *   summarizeCached,
 * } from '@molecule/api-ai-summarization-llm'
 *
 * // Works with cloud keys or a keyless local OpenAI-compatible server (e.g. Ollama):
 * //   baseUrl: process.env.OLLAMA_BASE_URL ?? 'http://localhost:11434/v1', apiKey: ''
 * const apiKey = process.env.OPENAI_API_KEY?.trim()
 * const baseUrl = process.env.OPENAI_BASE_URL?.trim()
 * const model = process.env.SUMMARY_MODEL?.trim() || (apiKey ? 'gpt-4o-mini' : undefined)
 * const online = Boolean(apiKey || baseUrl)
 * const summarizer = online
 *   ? createSummarizer({
 *       aiProvider: createOpenai({ apiKey: apiKey ?? '', ...(baseUrl ? { baseUrl } : {}), defaultModel: model }),
 *       model,
 *     })
 *   : undefined
 *
 * const cache = createFileSummaryCache('.cache/summaries.json')
 * const rows: Record<string, { available: boolean; summary?: string; model?: string }> = {}
 * for (const section of sections) {
 *   if (countWords(section.prose) < 80) continue // too short to be worth a summary
 *   const r = await summarizeCached(
 *     { text: section.prose, format: 'tldr', maxWords: 25, ...(model ? { model } : {}) },
 *     { cache, summarizer, offline: !online, strictCap: true },
 *   )
 *   // Key published rows by section.id (not only r.key) if two sections can share text.
 *   rows[section.id] =
 *     r.withinCap !== false && r.summary
 *       ? { available: true, summary: r.summary, ...(r.model ? { model: r.model } : {}) }
 *       : { available: false }
 * }
 * cache.save()
 * // publish `rows` (e.g. write it next to the page as summaries.json)
 * ```
 *
 * @remarks
 * - **Word, character, and sentence limits (`maxLength`, `maxWords`, `maxCharacters`, `sentences`):**
 *   `maxLength` is a soft word target hinted to the model (not enforced in code).
 *   `maxWords` (whitespace-separated via `countWords`), `maxCharacters` (trimmed
 *   Unicode code points via `countCharacters`, so multibyte UTF-8 text and emoji
 *   count as reader-visible characters), and `sentences` (defaults to `1` for
 *   `format: 'tldr'` or when `maxWords`/`maxCharacters` is set without `sentences`)
 *   are **hard caps enforced in code**; never truncate a summary by slicing words
 *   or characters mid-sentence. Effective normalized constraints are echoed back
 *   on `SummarizeResult.constraints` (and inspectable via `resolveEffectiveConstraints`).
 *   When neither `maxWords`, `maxCharacters`, nor `sentences` (and not
 *   `format: 'tldr'`) is set, `summarize()` makes one uncapped call (`attempts: 1`,
 *   `withinCap` omitted). Under hard caps, `cleanSummary()` strips
 *   `<think>`/`<thinking>` blocks, `TL;DR:`/`Summary:` prefixes, outer quotes, and
 *   inline markdown; `firstSentences(s, n)` keeps only a leading run of up to `n`
 *   complete sentences (using `Intl.Segmenter`, rejoining abbreviations like
 *   `e.g.`/`Dr.`, and recognizing ASCII `.!?` plus non-Latin terminal punctuation);
 *   `meetsCap(s, maxWords?, maxCharacters?)` requires terminal punctuation,
 *   `countWords(s) <= maxWords`, `countCharacters(s) <= maxCharacters`, and a
 *   non-function final word (rejecting cut-off endings like `"the"`, `"and"`, `"of"`).
 * - **Retry policy (`attempts`, `onCapFailure`):** capped summarization retries up to
 *   `attempts` calls (default `3`, minimum `1`), targeting ~70% of `maxWords` and
 *   ~75% of `maxCharacters` in the system prompt, omitting `temperature` (rejected by
 *   several models), and requesting `maxTokens: Math.max(2048, (maxWords ?? 60) * 16)`
 *   so reasoning models do not exhaust the budget before emitting text. Usage is
 *   summed across attempts. If every attempt runs long, it checks shorter leading
 *   complete-sentence prefixes against `meetsCap` (`withinCap: true`); otherwise it
 *   returns the closest complete-sentence candidate with `withinCap: false`. If zero
 *   attempts yield any complete sentence, `onCapFailure: 'throw'` (default) throws
 *   `ai-summarization.error.noText`, while `onCapFailure: 'empty'` returns
 *   `{ summary: '', withinCap: false, attempts, constraints, model, usage }`.
 * - **Strict cap enforcement (`strictCap: true` / `satisfiesSummaryCaps`):** in
 *   `summarizeCached(input, { cache, summarizer?, offline?, strictCap? })`, passing
 *   `strictCap: true` defaults `onCapFailure` to `'empty'` (unless explicitly set on
 *   `input`) and validates BOTH cached entries on read AND fresh provider results on
 *   write (including custom providers) with `satisfiesSummaryCaps` (non-empty,
 *   `meetsCap(trimmed, maxWords, maxCharacters)`, and exact leading `sentences` match
 *   with no trailing fragment). Any cached entry with `withinCap === false` or failing
 *   `satisfiesSummaryCaps` is treated as a cache miss; any fresh result that fails
 *   validation is NOT cached and returns `{ ...result, summary: '', withinCap: false, constraints, cached: false, key }`.
 *   Always check `result.withinCap !== false && result.summary` before publishing a summary.
 * - **Cache keys, invalidation, and offline reuse:** `summaryKey(input)` hashes
 *   (SHA-256 hex) whitespace-normalized `text` plus `[maxWords, sentences, maxLength,
 *   format, focus, normalizedModel]` (and `maxCharacters` when set), so changing the
 *   text or any option invalidates the entry automatically. `summaryContentKey(input)`
 *   hashes the same tuple without `model` and is stored as `contentKey` on cached rows:
 *   when `offline: true` and `input.model` is omitted, `summarizeCached` reuses a
 *   unique usable cached entry matching `contentKey` (or multiple entries with
 *   identical summary text; conflicting multi-model entries are rejected as ambiguous),
 *   returning `{ summary: '', withinCap: false, constraints, cached: false, key }`
 *   only on a true miss. `SummarizeResult.model` records the provider's `done` event
 *   `provider.model` (falling back to requested/configured `model`) and is persisted in
 *   the cache. `createFileSummaryCache(file)` stores `{ version: 1, entries }` atomically
 *   (`0o600`, no-op on `save()` when unchanged; corrupt JSON starts as a cold cache).
 *   Commit the cache file for deterministic offline builds. Server-only (Node `fs`/`crypto`):
 *   run in build scripts or server routes, never in client bundles.
 * - **Provider configuration (`createProvider`, `provider`, `setProvider`):**
 *   `createProvider({ aiProvider?, model? })` builds an `AISummarizationProvider`
 *   (`name: 'llm'`) over either an explicitly injected `AIProvider` instance, a named
 *   `ai` bond string, or the default bonded `@molecule/api-ai` provider (`input.provider`
 *   overrides a string `aiProvider`; `input.model` overrides `config.model`). The default
 *   export `provider` is `createProvider()`. Register globally with
 *   `setProvider(provider)` or `setProvider(name, provider)` from
 *   `@molecule/api-ai-summarization` (or `bond('ai-summarization', provider)`), after
 *   bonding an `@molecule/api-ai` provider (missing `ai` bonds throw at `summarize()`
 *   time, not at import).
 *
 * @module
 */

export * from './browser-guard.js'
export * from './cache.js'
export * from './provider.js'
