/**
 * Default (`llm`) AI summarization provider for molecule.dev.
 *
 * Use `createPublishedSummaries()` as the primary entry point for cached,
 * strictly validated batch summarization (or `summarizeCachedStrict()` +
 * `toPublishedSummaryRecord()` for a single item). Every accepted `row.summary`
 * has already passed sentence, word, and character cap checks without
 * mid-sentence chopping: publish accepted `row.summary` text unchanged, do NOT
 * post-process summaries with regex sentence splitters (which corrupt domain
 * names like `example.dev`, version numbers like `v2.1`, or abbreviations), and
 * NEVER fabricate AI attribution from extracted source prose when summarization
 * fails. Keep `{ available: false }` in JSON and omit unavailable items from
 * reader-facing annotations. Always pass `summarizers` straight through (even
 * `[]` in keyless builds) so verified cache hits are reused offline and cold
 * uncached items resolve to `{ available: false, reason: 'provider-missing' }`.
 * Set `onProviderError: 'throw'` (or `onFailure: 'throw'`) when a configured
 * provider breaking or returning invalid output after retries must fail loudly
 * instead of silently producing a green build.
 *
 * @example
 * ```typescript
 * import {
 *   createFileSummaryCache,
 *   createProvider as createSummarizer,
 *   createPublishedSummaries,
 * } from '@molecule/api-ai-summarization-llm'
 * import { createProvider as createOpenai } from '@molecule/api-ai-openai'
 *
 * const apiKey = process.env.OPENAI_API_KEY?.trim()
 * const summarizers = apiKey ? [createSummarizer({ aiProvider: createOpenai({ apiKey }) })] : []
 * const cache = createFileSummaryCache('.cache/summaries.json')
 * const { items } = await createPublishedSummaries(
 *   [{ id: 'intro', input: { text: 'Long section prose to summarize.' } }],
 *   {
 *     cache, summarizers, prompt: 'tldr-v1', requireMetadata: true,
 *     onProviderError: 'throw', saveCache: true,
 *     defaults: { format: 'tldr', maxWords: 25, maxCharacters: 180, sentences: 1, attempts: 3 },
 *   },
 * )
 * for (const row of items) if (row.available) console.log(row.id, row.summary, row.model)
 * ```
 *
 * @example
 * ```typescript
 * // Single-item strict cached summarization with explicit publication conversion:
 * import {
 *   createFileSummaryCache,
 *   createProvider as createSummarizer,
 *   summarizeCachedStrict,
 *   toPublishedSummaryRecord,
 * } from '@molecule/api-ai-summarization-llm'
 * import { createProvider as createOpenai } from '@molecule/api-ai-openai'
 *
 * const apiKey = process.env.OPENAI_API_KEY?.trim()
 * const summarizers = apiKey ? [createSummarizer({ aiProvider: createOpenai({ apiKey }) })] : []
 * const cache = createFileSummaryCache('.cache/summaries.json')
 * const item = {
 *   id: 'intro',
 *   input: { text: 'Introduction prose covering architecture.', format: 'tldr' as const, maxWords: 25, maxCharacters: 160 },
 * }
 * const raw = await summarizeCachedStrict(item.input, { cache, summarizers, prompt: 'section-tldr-v1' })
 * const record = toPublishedSummaryRecord(item, raw, { requireMetadata: true })
 * console.log(record.available ? record.summary : record.reason)
 * ```
 *
 * @remarks
 * ### Primary Contract
 *
 * - **Publish `row.summary` unchanged; never regex-split or fabricate fallbacks:**
 *   every `available: true` record from `createPublishedSummaries()` or
 *   `toPublishedSummaryRecord()` has already passed `satisfiesSummaryCaps()`
 *   using Unicode-aware sentence segmentation (`Intl.Segmenter` plus
 *   abbreviation handling). Publish accepted `row.summary` text unchanged. Do
 *   NOT post-process summaries with regex sentence splitters (which corrupt
 *   domain names like `example.dev`, version numbers like `v2.1`, or
 *   abbreviations such as `e.g.` and `Dr.`), and NEVER fabricate AI
 *   attribution from extracted source prose when summarization fails. Keep
 *   `{ available: false }` records in JSON output and omit unavailable items
 *   from reader-facing annotations.
 * - **Typed publication boundary & terminal failure policy (`createPublishedSummaries`, `toPublishedSummaryRecord`):**
 *   wraps `summarizeBatchStrict()` / `summarizeCachedStrict()` and returns
 *   deeply frozen discriminated `PublishedSummary` records
 *   (`{ id, available: true, summary, contentKey, cached, model?, prompt?, cacheKey? }`
 *   or `{ id, available: false, contentKey, cached: false, reason, error?, cacheKey? }`).
 *   Unavailable records forbid `summary`, `model`, and `prompt` at compile time
 *   so failed providers never leak mismatched models or half-populated rows.
 *   Pass `requireMetadata: true` when every published summary must carry
 *   non-empty, non-placeholder `model` and `prompt` provenance (converting
 *   incomplete hits to `reason: 'missing-metadata'`). Distinguish missing
 *   credentials / offline cache misses (`'provider-missing'`,
 *   `'offline-cache-miss'`) from configured provider failures (`'provider-error'`,
 *   `'cap-exceeded'`, `'invalid-output'`, `'missing-metadata'`): default
 *   `'unavailable'` records `{ available: false }` and continues, while
 *   `onProviderError: 'throw'` or `onFailure: 'throw'` throws
 *   `PublishedSummaryProviderError` when a configured provider breaks or
 *   exhausts retries with invalid output (without throwing on keyless
 *   `summarizers: []` misses or `offline: true` misses). Callbacks on
 *   `onFailure` observe all unavailable items; callbacks on `onProviderError`
 *   observe only configured-provider failures.
 * - **Primary strict cached APIs (`summarizeCachedStrict`, `summarizeBatchStrict`):**
 *   use `summarizeCachedStrict()` for one item and `summarizeBatchStrict()` for
 *   multi-item builds (bounded `concurrency`, default `4`, with in-flight
 *   deduplication for identical concurrent inputs and optional `onFailure` /
 *   `saveCache`). Both return discriminated `StrictSummary` values and
 *   revalidate EVERY cache read and fresh provider output with
 *   `satisfiesSummaryCaps()`. Over-cap, incomplete, or invalid outputs are
 *   never written to cache and never sliced mid-sentence.
 * - **Caps and retries without mid-sentence chopping:** `maxWords` counts
 *   whitespace-separated words; `maxCharacters` counts trimmed Unicode code
 *   points; `sentences: N` permits `1..N` complete sentences with terminal
 *   punctuation, a non-function final word, and zero trailing fragments (any
 *   hard cap or `format: 'tldr'` defaults `sentences` to `1`). `provider.ts`
 *   already implements bounded cap retries up to `attempts` (`maxAttempts`,
 *   default `3`, minimum `1`), targeting ~70% of `maxWords` and ~75% of
 *   `maxCharacters`, omitting `temperature`, requesting
 *   `maxTokens: Math.max(2048, (maxWords ?? 60) * 16)`, and stripping
 *   `<think>`/`<thinking>` blocks, `TL;DR:`/`Summary:` prefixes, outer quotes,
 *   and inline markdown via `cleanSummary()`. Callers do NOT need nested retry
 *   wrappers around `provider.summarize()`, `summarizeCachedStrict()`, or
 *   `createPublishedSummaries()`.
 * - **In-flight deduplication, ordered fallback, and cancellation:** identical
 *   concurrent calls sharing one `SummaryCache` and provider chain share a
 *   single upstream request with ref-counted `AbortSignal` isolation (aborting
 *   one caller never cancels another waiter; aborting all waiters cancels the
 *   upstream provider immediately without writing to cache). `summarizers` tries
 *   explicit providers in order with isolated `summaryKey()` entries per
 *   provider/model and zero silent fallback to globally bonded vendors,
 *   preserving the actual responding model on success. Unavailable results
 *   discriminate via `reason`: `'empty-input' | 'offline-cache-miss' |
 *   'provider-missing' | 'cap-exceeded' | 'invalid-output' | 'provider-error'`
 *   (plus `'missing-metadata'` in publication helpers when `requireMetadata: true`).
 * - **Cache identity, keyless offline reuse, and corrupted-cache recovery:**
 *   `summaryKey(input)` hashes whitespace-normalized `text` plus `[maxWords,
 *   sentences, maxLength, format, focus, model, maxCharacters?, { provider }?]`;
 *   `summaryContentKey(input)` hashes the same tuple without `model` or
 *   `provider` (`contentKey`). Do NOT short-circuit before opening the cache
 *   when no API key is set: passing `offline: true` OR an explicitly empty
 *   `summarizers: []` (with `offline` not `false`) performs safe offline lookup
 *   without consulting any globally bonded provider, checks ambiguity across all
 *   matching entries before returning a hit, reuses a unique valid entry
 *   (preserving stored `model` and `prompt`), and marks only uncached or
 *   conflicting items unavailable (`'offline-cache-miss'` or
 *   `'provider-missing'`). `createFileSummaryCache(file)` writes
 *   `{ version: 1, entries }` atomically (`0o600`, no-op when unchanged,
 *   cleaning up temp files and rethrowing on failed writes) and recovers cleanly
 *   from corrupted JSON or malformed entry rows as a cold cache.
 * - **`input.focus` vs `options.prompt` provenance:** `input.focus` controls
 *   the active steering instruction sent to the model AND participates in both
 *   `summaryKey()` and `summaryContentKey()` cache identity, so changing
 *   `focus` always causes a cache miss consistently online and offline.
 *   `options.prompt` is non-key provenance metadata recorded for newly
 *   generated summaries on `CachedSummary` and the `available: true` branch
 *   (never raw source text, credentials, retry transcripts, or error
 *   payloads); warm and keyless cache hits preserve and return the historical
 *   `prompt` and `model` that originally produced the cached row. If an
 *   application needs a changed instruction to invalidate cached summaries,
 *   put that steering instruction in `input.focus` consistently online and
 *   offline.
 * - **Provider decoration, custom validation policies, and cache identity:**
 *   pass `maxAttempts`, `validateSummary`, and `policyId` directly on
 *   `createProvider()`, `summarizeCachedStrict()`, `summarizeBatchStrict()`, or
 *   `createPublishedSummaries()`, or wrap an existing provider with
 *   `decorateSummarizer()` / `withSummaryPolicy()` / `inheritSummarizerIdentity()`.
 *   Transparent decoration preserves the wrapped provider's `aiProvider` and
 *   `model` cache key without duplicating entries; distinct `model` or
 *   `policyId` values stay isolated. Configured `validateSummary` predicates
 *   run consistently on both fresh retries and cached rows so invalid cached
 *   rows regenerate and rejected content is never returned as accepted.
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
export {
  getLlmProviderConfig,
  inheritSummarizerIdentity,
  type ResolvedSummarizerIdentity,
  resolveSummarizerIdentity,
  SUMMARIZER_IDENTITY,
  type SummarizerIdentityOverrides,
} from './provider-config.js'
export * from './publication.js'
