/**
 * Default (`llm`) AI summarization provider for molecule.dev.
 *
 * Use `createPublishedSummaries` (batch publication boundary) or
 * `summarizeCachedStrict` + `toPublishedSummaryRecord` (single item) as the
 * primary path: hard word, character, and sentence caps are enforced without
 * mid-sentence chopping, so publish accepted summaries directly without writing
 * a second local validator or extractive prose-copying fallback. Always pass
 * `summarizers` straight through (even `[]` in keyless builds) so verified
 * cache hits are reused offline and only uncached items resolve to
 * `{ available: false, reason: 'provider-missing' }`.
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
 *
 * // Pass summarizers (even []) without short-circuiting; publish accepted rows directly.
 * const { items } = await createPublishedSummaries(
 *   [{ id: 'intro', input: { text: 'Long section prose to summarize.' } }],
 *   { cache, summarizers, defaults: { format: 'tldr', maxWords: 25 }, prompt: 'tldr-v1', saveCache: true },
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
 * - **Typed publication boundary (`createPublishedSummaries`, `toPublishedSummaryRecord`):**
 *   wraps `summarizeBatchStrict()` / `summarizeCachedStrict()` and returns
 *   deeply frozen discriminated `PublishedSummary` records
 *   (`{ id, available: true, summary, contentKey, cached, model?, prompt?, cacheKey? }`
 *   or `{ id, available: false, contentKey, cached: false, reason, error?, cacheKey? }`).
 *   Unavailable records forbid `summary`, `model`, and `prompt` at compile time
 *   so failed providers never leak mismatched models or half-populated rows.
 *   Accepted summaries have already passed `satisfiesSummaryCaps()`; publish
 *   them directly without adding an ad-hoc second validator or prose-copying
 *   fallback. Pass `requireMetadata: true` when every published summary must
 *   carry non-empty, non-placeholder `model` and `prompt` provenance (converting
 *   incomplete hits to `reason: 'missing-metadata'`).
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
 *   `{ version: 1, entries }` atomically (`0o600`, no-op when unchanged) and
 *   recovers cleanly from corrupted JSON or malformed entry rows as a cold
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
export * from './publication.js'
