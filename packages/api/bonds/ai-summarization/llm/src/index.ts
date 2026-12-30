/**
 * Default (`llm`) AI summarization provider for molecule.dev.
 *
 * Composes any bonded `@molecule/api-ai` chat provider with hard word,
 * character, and sentence cap enforcement, strict discriminated results
 * (`summarizeCachedStrict` as the primary recommended cached API, plus
 * uncached `summarizeStrict`), explicit ordered fallback via `summarizers`,
 * safe `prompt` provenance, and an atomic hashed file cache for deterministic
 * offline builds.
 *
 * @example
 * ```typescript
 * import { createProvider as createOpenai } from '@molecule/api-ai-openai'
 * import {
 *   createFileSummaryCache,
 *   createProvider as createSummarizer,
 *   summarizeCachedStrict,
 * } from '@molecule/api-ai-summarization-llm'
 *
 * const apiKey = process.env.OPENAI_API_KEY?.trim()
 * const summarizers = apiKey ? [createSummarizer({ aiProvider: createOpenai({ apiKey }) })] : []
 * const cache = createFileSummaryCache('.cache/summaries.json')
 * // Pass summarizers directly without an early empty guard: summarizers: [] is
 * // cache-first and network-free by default, returning valid cached summaries.
 * const res = await summarizeCachedStrict(
 *   { text: 'Long section prose to summarize.', format: 'tldr', maxWords: 25, maxCharacters: 160 },
 *   { cache, summarizers, prompt: 'section-tldr-v1' },
 * )
 * cache.save()
 * if (res.available) console.log(res.summary, res.model, res.prompt)
 * ```
 *
 * @remarks
 * ### Compact Contract
 *
 * - **Cache lookup order and content identity:** `summaryKey(input)` hashes
 *   whitespace-normalized `text` plus `[maxWords, sentences, maxLength, format,
 *   focus, model, maxCharacters?, { provider }?]`; `summaryContentKey(input)`
 *   hashes the same tuple without `model` or `provider` (`contentKey`). Online
 *   calls with providers check each candidate's isolated `summaryKey()` in order
 *   before calling that provider and store valid outputs with `contentKey`.
 * - **`offline: true`, empty `summarizers: []`, and `offline: false`:** passing
 *   an explicitly empty `summarizers: []` (with no `summarizer` and `offline`
 *   not set to `false`) is cache-first and network-free by default: it resolves
 *   offline identity without consulting any globally bonded provider, scans
 *   matching `contentKey` entries (including any default-key entry) when
 *   `model` or `provider` is omitted, reuses a unique valid entry (or identical
 *   duplicates, preserving stored `model` and `prompt`), rejects conflicting
 *   multi-model/provider entries, and returns `{ available: false, reason:
 *   'provider-missing' }` on miss or ambiguity. `offline: true` applies the
 *   same safe lookup and returns `'offline-cache-miss'` on miss or ambiguity.
 *   Pass `offline: false` with `summarizers: []` to opt out of offline cache
 *   fallback (still never consulting a globally bonded provider).
 * - **Caps (`maxWords`, `maxCharacters`, `sentences`):** `maxWords` counts
 *   whitespace-separated words; `maxCharacters` counts trimmed Unicode code
 *   points (so multibyte characters and surrogate-pair emoji each count as 1);
 *   `sentences: N` allows up to `N` complete sentences (`1..N`) with terminal
 *   punctuation, a non-function final word, and zero trailing fragments. Any
 *   hard-capped request (`maxWords`, `maxCharacters`, `sentences`, or
 *   `format: 'tldr'`) defaults `sentences` to `1` complete sentence.
 * - **Retries, ordered fallback, cancellation, and unavailable reasons:**
 *   capped calls retry up to `attempts` (default `3`, minimum `1`) without
 *   mid-sentence slicing; `summarizers` tries explicit providers in order with
 *   isolated cache keys and zero silent fallback to unconfigured or globally
 *   bonded providers; `AbortSignal` cancels retries and fallback immediately
 *   without writing to cache. Unavailable results discriminate via `reason`:
 *   `'empty-input' | 'offline-cache-miss' | 'provider-missing' |
 *   'cap-exceeded' | 'invalid-output' | 'provider-error'`.
 * - **`input.focus` vs `options.prompt` provenance:** `input.focus` steers the
 *   model prompt AND is hashed into both `summaryKey()` and
 *   `summaryContentKey()` (changing `focus` creates a separate cache entry).
 *   `options.prompt` is non-key provenance metadata recording reusable
 *   instruction text or a prompt ID on `CachedSummary` and the `available: true`
 *   branch (never raw source text, credentials, retry transcripts, or error
 *   payloads; cached hits return the stored `entry.prompt` that produced them).
 *
 * ### Behavioral Guarantees
 *
 * - **Primary cached API (`summarizeCachedStrict`):** use `summarizeCachedStrict()`
 *   (or uncached `summarizeStrict()`) for all strict cached summaries; it
 *   returns a discriminated `StrictSummary` (`{ available: true; summary;
 *   model?; prompt? }` or `{ available: false; reason }`) and enforces
 *   `maxWords`, `maxCharacters` (trimmed Unicode code points), and `sentences`
 *   (up to `N` complete sentences, defaulting to `1` in capped mode) uniformly
 *   across every cache read, retry, ordered fallback, and final value with zero
 *   uncapped fallback. Best-effort `summarizeCached()` and
 *   `provider.summarize()` remain available for callers that explicitly opt
 *   into closest complete-sentence fallback (`withinCap: false`).
 * - **Ordered fallback, safe `prompt` provenance, and cancellation:** pass
 *   `summarizers` (in addition to or instead of `summarizer`) to try explicit
 *   providers in caller-specified order with isolated `summaryKey()` entries
 *   per provider/model and zero silent fallback to unconfigured vendors.
 *   Optional `prompt` metadata on `CachedSummary` and the `available: true`
 *   branch records only reusable instruction text or a prompt ID (never raw
 *   source text, credentials, retry transcripts, or error payloads).
 *   `AbortSignal` cancellation stops retries and fallback immediately without
 *   writing to cache.
 * - **Cache revalidation:** `summarizeCachedStrict()` (and `summarizeCached()`
 *   with `strictCap: true`) revalidates BOTH cached entries on read AND fresh
 *   provider outputs on write via `satisfiesSummaryCaps()` (non-empty,
 *   `meetsCap`, `1..sentences` complete sentences with no trailing fragments,
 *   terminal punctuation, non-function final word). Stale or over-cap cache
 *   rows are treated as misses; over-cap or invalid provider outputs (even when
 *   a custom provider claims `withinCap: true`) are never written to cache.
 * - **Retries without mid-sentence truncation:** under hard caps (`maxWords`,
 *   `maxCharacters`, `sentences`, or `format: 'tldr'`), `summarize()` retries up
 *   to `attempts` calls (default `3`, minimum `1`), targeting ~70% of `maxWords`
 *   and ~75% of `maxCharacters`, omitting `temperature`, requesting
 *   `maxTokens: Math.max(2048, (maxWords ?? 60) * 16)`, and summing token usage
 *   across attempts. `cleanSummary()` strips `<think>`/`<thinking>` blocks,
 *   `TL;DR:`/`Summary:` prefixes, outer quotes, and inline markdown. Sentences
 *   are never sliced mid-phrase.
 * - **Model and provider identity:** `model` records the provider's `done` event
 *   `provider.model`, falling back to `input.model` and then `config.model`, and
 *   is persisted in each cache row. Cached calls also include the configured
 *   `aiProvider` identity (from `LlmSummarizationConfig`, the bonded AI
 *   provider, or a custom summarizer's `name`) in the cache key whenever
 *   `input.provider` is omitted so switching providers never serves stale
 *   summaries across providers.
 * - **Keyless offline cache reuse vs unavailable results:** `summaryKey(input)`
 *   hashes whitespace-normalized `text` plus `[maxWords, sentences, maxLength,
 *   format, focus, model, maxCharacters?, { provider }?]`; `summaryContentKey(input)`
 *   hashes the same tuple without `model` or `provider` (`contentKey`). When
 *   `offline: true` OR an explicitly empty `summarizers: []` is supplied (and
 *   `offline` is not explicitly `false`), `summarizeCachedStrict()` resolves
 *   offline identity without consulting any globally bonded provider, checks
 *   ambiguity across all matching entries (including any default-key entry)
 *   before returning a hit, and reuses a unique valid entry (or multiple
 *   entries with identical summary text, preserving stored `model` and
 *   `prompt`). Conflicting multi-model/provider entries or misses return
 *   `{ available: false, reason: 'offline-cache-miss' }` when `offline: true`
 *   and `{ available: false, reason: 'provider-missing' }` when
 *   `summarizers: []` is passed without `offline: true`. Passing
 *   `offline: false` with `summarizers: []` disables the offline cache lookup
 *   explicitly and returns `'provider-missing'`. Missing providers or missing
 *   API keys return `{ available: false, reason: 'provider-missing' }` instead
 *   of throwing.
 * - **Atomic file cache and server-only runtime:** `createFileSummaryCache(file)`
 *   writes `{ version: 1, entries }` atomically (`0o600`, no-op when unchanged;
 *   corrupt JSON starts cold). Uses Node `fs`/`crypto` and throws in browser
 *   bundles.
 *
 * @example
 * ```typescript
 * // Global bond wiring for best-effort server handlers.
 * import { setProvider as setAIProvider } from '@molecule/api-ai'
 * import { provider as openai } from '@molecule/api-ai-openai'
 * import { requireProvider, setProvider as setSummarizer } from '@molecule/api-ai-summarization'
 * import { provider as summarization } from '@molecule/api-ai-summarization-llm'
 *
 * setAIProvider(openai)
 * setSummarizer(summarization)
 *
 * const { summary, usage } = await requireProvider().summarize({
 *   text: 'Quarterly revenue grew while operating costs stayed flat.',
 *   format: 'bullets',
 *   maxLength: 60,
 *   focus: 'the financial impact',
 * })
 * console.log(summary, usage)
 * ```
 *
 * @example
 * ```typescript
 * // Build-time strict cached summaries for sections with offline fallback.
 * import { createProvider as createOpenai } from '@molecule/api-ai-openai'
 * import {
 *   countWords,
 *   createFileSummaryCache,
 *   createProvider as createSummarizer,
 *   summarizeCachedStrict,
 *   type StrictSummary,
 * } from '@molecule/api-ai-summarization-llm'
 *
 * export async function buildSectionSummaries(
 *   sections: Array<{ id: string; prose: string }>,
 *   cacheFile: string,
 * ): Promise<Record<string, StrictSummary>> {
 *   const apiKey = process.env.OPENAI_API_KEY?.trim()
 *   const baseUrl = process.env.OPENAI_BASE_URL?.trim()
 *   const model = process.env.SUMMARY_MODEL?.trim() || (apiKey ? 'gpt-4o-mini' : undefined)
 *   const online = Boolean(apiKey || baseUrl)
 *   const summarizers = online
 *     ? [
 *         createSummarizer({
 *           aiProvider: createOpenai({
 *             apiKey: apiKey ?? '',
 *             ...(baseUrl ? { baseUrl } : {}),
 *             defaultModel: model,
 *           }),
 *           model,
 *         }),
 *       ]
 *     : []
 *
 *   const cache = createFileSummaryCache(cacheFile)
 *   const rows: Record<string, StrictSummary> = {}
 *   for (const section of sections) {
 *     if (countWords(section.prose) < 80) continue
 *     // Empty summarizers: [] is cache-first and network-free by default.
 *     rows[section.id] = await summarizeCachedStrict(
 *       { text: section.prose, format: 'tldr', maxWords: 25, ...(model ? { model } : {}) },
 *       { cache, summarizers },
 *     )
 *   }
 *   cache.save()
 *   return rows
 * }
 * ```
 *
 * @module
 */

export * from './browser-guard.js'
export * from './cache.js'
export * from './provider.js'
