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
 * const summarizer = apiKey ? createSummarizer({ aiProvider: createOpenai({ apiKey }) }) : undefined
 * const cache = createFileSummaryCache('.cache/summaries.json')
 * const res = await summarizeCachedStrict(
 *   { text: 'Long section prose to summarize.', format: 'tldr', maxWords: 25, maxCharacters: 160 },
 *   { cache, summarizer, offline: !apiKey, prompt: 'section-tldr-v1' },
 * )
 * cache.save()
 * if (res.available) console.log(res.summary, res.model, res.prompt)
 * ```
 *
 * @remarks
 * ### Behavioral Guarantees
 *
 * - **Primary cached API (`summarizeCachedStrict`):** use `summarizeCachedStrict()`
 *   (or uncached `summarizeStrict()`) for all strict cached summaries; it
 *   returns a discriminated `StrictSummary` (`{ available: true; summary;
 *   model?; prompt? }` or `{ available: false; reason }`) and enforces
 *   `maxWords`, `maxCharacters` (trimmed Unicode code points), and `sentences`
 *   uniformly across every cache read, retry, ordered fallback, and final value
 *   with zero uncapped fallback. Best-effort `summarizeCached()` and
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
 *   `meetsCap`, exact complete-sentence count, terminal punctuation, non-function
 *   final word). Stale or over-cap cache rows are treated as misses; over-cap or
 *   invalid provider outputs (even when a custom provider claims `withinCap: true`)
 *   are never written to cache.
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
 *   `offline: true` and `input.model` or provider identity is omitted,
 *   `summarizeCachedStrict()` resolves ambiguity across all matching entries
 *   (including any default-key entry) before returning a hit, reuses a unique
 *   valid entry (or multiple entries with identical summary text, preserving
 *   stored `model` and `prompt`), and rejects conflicting multi-model/provider
 *   entries or misses with `{ available: false, reason: 'offline-cache-miss' }`.
 *   Missing providers or missing API keys return
 *   `{ available: false, reason: 'provider-missing' }` instead of throwing.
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
 *   const summarizer = online
 *     ? createSummarizer({
 *         aiProvider: createOpenai({
 *           apiKey: apiKey ?? '',
 *           ...(baseUrl ? { baseUrl } : {}),
 *           defaultModel: model,
 *         }),
 *         model,
 *       })
 *     : undefined
 *
 *   const cache = createFileSummaryCache(cacheFile)
 *   const rows: Record<string, StrictSummary> = {}
 *   for (const section of sections) {
 *     if (countWords(section.prose) < 80) continue
 *     rows[section.id] = await summarizeCachedStrict(
 *       { text: section.prose, format: 'tldr', maxWords: 25, ...(model ? { model } : {}) },
 *       { cache, summarizer, offline: !online },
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
