/**
 * Default (`llm`) AI summarization provider for molecule.dev.
 *
 * Use `summarizeCachedStrict` (single item) and `summarizeBatchStrict` (bounded
 * concurrent batch with in-flight deduplication) as the primary integrated path:
 * hard word, character, and sentence caps enforced without mid-sentence chopping,
 * explicit ordered fallback via `summarizers`, safe `prompt` provenance,
 * `AbortSignal` cancellation, and an atomic hashed file cache for deterministic
 * offline and keyless builds.
 *
 * @example
 * ```typescript
 * import {
 *   summarizeCachedStrict,
 *   createFileSummaryCache,
 *   createProvider as createSummarizer,
 * } from '@molecule/api-ai-summarization-llm'
 * import { createProvider as createOpenai } from '@molecule/api-ai-openai'
 *
 * const apiKey = process.env.OPENAI_API_KEY?.trim()
 * const summarizers = apiKey ? [createSummarizer({ aiProvider: createOpenai({ apiKey }) })] : []
 * const cache = createFileSummaryCache('.cache/summaries.json')
 *
 * // Empty summarizers: [] is cache-first and offline by default.
 * const single = await summarizeCachedStrict(
 *   { text: 'Long section prose to summarize.', format: 'tldr', maxWords: 25, maxCharacters: 160 },
 *   { cache, summarizers, prompt: 'section-tldr-v1' },
 * )
 * if (single.available) console.log(single.summary, single.model)
 * ```
 *
 * @example
 * ```typescript
 * // Bounded-concurrency batch with automatic in-flight dedup and failure logging:
 * import {
 *   summarizeBatchStrict,
 *   createFileSummaryCache,
 *   createProvider as createSummarizer,
 * } from '@molecule/api-ai-summarization-llm'
 * import { createProvider as createOpenai } from '@molecule/api-ai-openai'
 *
 * const apiKey = process.env.OPENAI_API_KEY?.trim()
 * const summarizers = apiKey ? [createSummarizer({ aiProvider: createOpenai({ apiKey }) })] : []
 * const cache = createFileSummaryCache('.cache/summaries.json')
 * const bySection = await summarizeBatchStrict(
 *   [
 *     { id: 'intro', input: { text: 'Introduction prose covering architecture.' } },
 *     { id: 'cache', input: { text: 'Caching details and key invalidation rules.' } },
 *   ],
 *   {
 *     cache,
 *     summarizers,
 *     concurrency: 4,
 *     defaults: { format: 'tldr', maxWords: 25, maxCharacters: 160 },
 *     prompt: 'section-tldr-v1',
 *     saveCache: true,
 *     onFailure: (f) => console.warn(`Summary unavailable for ${f.id}: ${f.reason}`, f.error ?? ''),
 *   },
 * )
 * console.log(bySection.intro)
 * ```
 *
 * @remarks
 * ### Primary Contract
 *
 * - **Primary strict cached APIs (`summarizeCachedStrict`, `summarizeBatchStrict`):**
 *   use `summarizeCachedStrict()` for one item and `summarizeBatchStrict()` for
 *   multi-item builds (bounded `concurrency`, default `4`, with in-flight
 *   deduplication for identical concurrent inputs and optional `onFailure` /
 *   `saveCache`). Both return discriminated `StrictSummary` values
 *   (`{ available: true; summary; model?; prompt? }` or
 *   `{ available: false; reason; error? }`) and revalidate EVERY cache read and
 *   fresh provider output with `satisfiesSummaryCaps()`. Over-cap, incomplete,
 *   or invalid outputs are never written to cache and never sliced mid-sentence.
 * - **Caps and retries without mid-sentence chopping:** `maxWords` counts
 *   whitespace-separated words; `maxCharacters` counts trimmed Unicode code
 *   points; `sentences: N` permits `1..N` complete sentences with terminal
 *   punctuation, a non-function final word, and zero trailing fragments (any
 *   hard cap or `format: 'tldr'` defaults `sentences` to `1`). Capped calls
 *   retry up to `attempts` (default `3`, minimum `1`), targeting ~70% of
 *   `maxWords` and ~75% of `maxCharacters`, omitting `temperature`, requesting
 *   `maxTokens: Math.max(2048, (maxWords ?? 60) * 16)`, and stripping
 *   `<think>`/`<thinking>` blocks, `TL;DR:`/`Summary:` prefixes, outer quotes,
 *   and inline markdown via `cleanSummary()`.
 * - **In-flight deduplication, ordered fallback, and cancellation:** identical
 *   concurrent calls sharing one `SummaryCache` and provider chain share a
 *   single upstream request with ref-counted `AbortSignal` isolation (aborting
 *   one caller never cancels another waiter; aborting all waiters cancels the
 *   upstream provider immediately without writing to cache). `summarizers` tries
 *   explicit providers in order with isolated `summaryKey()` entries per
 *   provider/model and zero silent fallback to globally bonded vendors.
 *   Unavailable results discriminate via `reason`: `'empty-input' |
 *   'offline-cache-miss' | 'provider-missing' | 'cap-exceeded' |
 *   'invalid-output' | 'provider-error'`.
 * - **Cache identity, keyless offline reuse, and corrupted-cache recovery:**
 *   `summaryKey(input)` hashes whitespace-normalized `text` plus `[maxWords,
 *   sentences, maxLength, format, focus, model, maxCharacters?, { provider }?]`;
 *   `summaryContentKey(input)` hashes the same tuple without `model` or
 *   `provider` (`contentKey`). Passing `offline: true` OR an explicitly empty
 *   `summarizers: []` (with `offline` not `false`) performs safe offline lookup
 *   without consulting any globally bonded provider, checks ambiguity across all
 *   matching entries before returning a hit, reuses a unique valid entry
 *   (preserving stored `model` and `prompt`), and returns `'offline-cache-miss'`
 *   or `'provider-missing'` on miss or conflict. `createFileSummaryCache(file)`
 *   writes `{ version: 1, entries }` atomically (`0o600`, no-op when unchanged)
 *   and recovers cleanly from corrupted JSON or malformed entry rows as a cold
 *   cache.
 * - **`input.focus` vs `options.prompt` provenance:** `input.focus` steers the
 *   model prompt AND is hashed into both `summaryKey()` and
 *   `summaryContentKey()`. `options.prompt` is non-key provenance metadata
 *   recording reusable instruction text or a prompt ID on `CachedSummary` and
 *   the `available: true` branch (never raw source text, credentials, retry
 *   transcripts, or error payloads).
 * - **Best-effort API and server-only runtime:** `summarizeCached()` and
 *   `provider.summarize()` remain available when callers explicitly want
 *   closest complete-sentence fallback (`withinCap: false`). Uses Node
 *   `fs`/`crypto` and throws in browser bundles.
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
 * @module
 */

export * from './browser-guard.js'
export * from './cache.js'
export * from './provider.js'
