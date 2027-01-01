/**
 * Default (`llm`) AI summarization provider, cap validator, and persistent
 * offline-safe summary cache for molecule.dev.
 *
 * **Compose `createProvider()` + `createFileSummaryCache()` directly (do NOT
 * write a custom LLM or retry wrapper):**
 *
 * ### Transport & Provenance Contract
 *
 * | Field | Transport & Cache Behavior |
 * | --- | --- |
 * | `input.text` | First `user` message in `params.messages` |
 * | `input.focus` | Incorporated into `params.system` (`Focus on: ...`) and hashed into `summaryKey()` / `summaryContentKey()` |
 * | `options.prompt` | Recorded provenance metadata only (never sent in `params.messages` or `params.system`; not hashed into cache keys) |
 * | `result.prompt` | Generated system instructions returned by `provider.summarize()` (fallback provenance when `options.prompt` is omitted) |
 * | Retry feedback | Additional `assistant` / `user` conversation messages in `params.messages` |
 *
 * - **Offline & keyless caching (`summarizers: []`):** pass `summarizers`
 *   straight through (including `summarizers: []` or `offline: true`) with
 *   `createFileSummaryCache('.cache/summaries.json')`. Warm hits revalidate
 *   caps + `validateSummary` and return `{ available: true, cached: true,
 *   summary, model, prompt }`; cold misses resolve to `{ available: false,
 *   cached: false, reason: 'provider-missing' | 'offline-cache-miss' }`.
 * - **Validation & `policyId` matching:** `createProvider()` cleans `<think>` /
 *   `TL;DR:` prefixes via `cleanSummary()`, selects complete sentences via
 *   `firstSentences()` (`Intl.Segmenter`), passes `input.text` as
 *   `params.messages[0]` and `input.focus` into `params.system` + cache keys
 *   (while `options.prompt` records provenance metadata only), enforces
 *   `maxWords`/`maxCharacters`/`sentences`/`validateSummary` across retries
 *   (default `sentences: 1`, `maxAttempts: 3`) and cache reads, hashes
 *   `policyId` symmetrically online and keyless, never caches invalid outputs,
 *   and supports `onProviderError: 'throw'` without failing keyless misses.
 *
 * @example
 * ```typescript
 * import { createFileSummaryCache, createProvider as createSummarizer, createPublishedSummaries } from '@molecule/api-ai-summarization-llm'
 * import { createProvider as createOpenai } from '@molecule/api-ai-openai'
 *
 * const key = process.env.OPENAI_API_KEY?.trim()
 * const { items } = await createPublishedSummaries(
 *   [{ id: 'intro', input: { text: 'SOURCE_TEXT_SENTINEL: Replicas flush WAL first.', focus: 'FOCUS_SENTINEL: durability' } }],
 *   {
 *     cache: createFileSummaryCache('.cache/summaries.json'),
 *     summarizers: key ? [createSummarizer({ aiProvider: createOpenai({ apiKey: key }) })] : [],
 *     prompt: 'PROVENANCE_PROMPT_SENTINEL: v1',
 *     requireMetadata: true,
 *     onProviderError: 'throw',
 *     saveCache: true,
 *     defaults: { format: 'tldr', maxWords: 25, maxCharacters: 180, sentences: 1 },
 *   },
 * )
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
 * ### Behavioral Guarantees
 *
 * - **Offline & keyless caching (`createFileSummaryCache`, `summarizers: []`):** never short-circuit before opening the cache when keys are absent. Passing `summarizers: []` (with `offline` not `false`) or `offline: true` performs safe offline lookup with zero global provider fallback, revalidates caps + `validateSummary`, preserves stored `model`/`prompt`, and marks only uncached/conflicting rows unavailable (`'provider-missing' | 'offline-cache-miss'`). File caches write `{ version: 1, entries }` atomically (`0o600`, no-op when unchanged) and recover from corrupt JSON as a cold cache.
 * - **Transport contract, symmetric `policyId` matching & provider identity:** `input.text` is the first `user` message in `params.messages`, `input.focus` goes into `params.system` and participates in `summaryKey()`/`summaryContentKey()` (alongside normalized `text`, caps, `format`, `model`, `provider`, and `policyId`), `options.prompt` is non-key provenance metadata recorded only on fresh cache rows (warm hits preserve historical `prompt`/`model` and never send `options.prompt` in `params.messages`), `result.prompt` returns the provider's generated system instructions, and retry feedback appends extra `assistant`/`user` messages. On keyless `summarizers: []` or `offline: true` builds, an explicit `policyId` matches ONLY entries with that exact normalized `policyId`, while an omitted `policyId` matches unambiguous policy-tagged entries via `entry.policyId`; conflicting entries miss. `decorateSummarizer()`, `withSummaryPolicy()`, `inheritSummarizerIdentity()`, `resolveSummarizerIdentity()`, and `getLlmProviderConfig()` preserve wrapped `aiProvider`/`model` cache identity while isolating distinct `model` or `policyId` policies.
 * - **Built-in cleaning, complete sentences & validation (`validateSummary`):** `createProvider({ aiProvider, model?, maxAttempts?, validateSummary?, policyId? })` defaults capped requests (`maxWords`, `maxCharacters`, `sentences`, `format: 'tldr'`) to `sentences: 1` and `maxAttempts: 3` (~70% word / ~75% char targets, `temperature` omitted, `maxTokens >= 2048`). `cleanSummary()` strips `<think>`/`<thinking>`, `TL;DR:`/`Summary:` prefixes, outer quotes, and inline markdown; `firstSentences()` (`Intl.Segmenter`) selects whole sentences before `satisfiesSummaryCaps()` + `validateSummary` on retries and cache reads. Invalid outputs are never cached; publish accepted `row.summary` unchanged without regex splitters (which corrupt domains like `example.dev` or versions like `v2.1`) or fabricated prose fallbacks.
 * - **Publication boundary & failure behavior (`createPublishedSummaries`, `toPublishedSummaryRecord`):** returns deeply frozen discriminated `PublishedSummary` rows (`available: true` with `summary`, `contentKey`, `cached`, `model?`, `prompt?`, `cacheKey?`; `{ available: false }` forbids `summary`/`model`/`prompt` at compile time and sets `reason`: `'empty-input' | 'offline-cache-miss' | 'provider-missing' | 'cap-exceeded' | 'invalid-output' | 'provider-error' | 'missing-metadata'`). `requireMetadata: true` converts rows lacking non-placeholder `model`/`prompt` to `'missing-metadata'`; `onProviderError: 'throw'` throws `PublishedSummaryProviderError` on configured-provider errors/exhaustion while allowing keyless `summarizers: []` and `offline: true` misses.
 * - **Concurrency, dedup, cancellation & server-only runtime:** `summarizeBatchStrict()` bounds concurrency (default `4`), shares one upstream call across identical concurrent inputs with ref-counted `AbortSignal` isolation (aborting one waiter never cancels peers; aborting all cancels upstream without caching), tries explicit `summarizers` in order with zero silent global fallback, and throws in browser bundles (Node `fs`/`crypto`). Best-effort `summarizeCached()` / `provider.summarize()` remain available for `withinCap: false` fallback.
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
