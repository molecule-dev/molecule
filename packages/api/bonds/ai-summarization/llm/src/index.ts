/**
 * Strict LLM summarization, identity-preserving decoration, and persistent
 * offline-safe caching for molecule.dev.
 *
 * Compose `createPublishedSummaries()` + `createProvider()` +
 * `createFileSummaryCache()` (with `decorateSummarizer()`, `withSummaryPolicy()`,
 * or `inheritSummarizerIdentity()` for wrappers). `createProvider()` selects
 * whole sentences via `firstSentences()` without regex slicing; keep
 * unavailable rows as `{ available: false }`.
 *
 * @example
 * ```typescript
 * import { createFileSummaryCache, createProvider, createPublishedSummaries, withSummaryPolicy } from '@molecule/api-ai-summarization-llm'
 * import { createProvider as createOpenai } from '@molecule/api-ai-openai'
 *
 * const key = process.env.OPENAI_API_KEY?.trim()
 * const summarizers = key
 *   ? [withSummaryPolicy(createProvider({ aiProvider: createOpenai({ apiKey: key }) }), { id: 'v1', validate: (s) => !s.includes('TBD') })]
 *   : []
 * const { items } = await createPublishedSummaries(
 *   [{ id: 'intro', input: { text: 'SOURCE_TEXT_SENTINEL: Replicas flush WAL.', focus: 'FOCUS_SENTINEL: durability' } }],
 *   {
 *     cache: createFileSummaryCache('.cache/summaries.json'),
 *     summarizers,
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
 * - **Persistent & offline cache:** keep `cache` or exclusive `cacheFilePath` across online and keyless/`offline: true` builds (keys control only `summarizers`). `summarizers: []` revalidates caps/`validateSummary`, keeps `model`/`prompt`, marks misses `'provider-missing' | 'offline-cache-miss'`, writes `0o600` atomically, and handles corrupt JSON.
 * - **Identity & wrappers:** `summaryKey()`/`summaryContentKey()` hash `text`, `focus`, caps, `format`, `model`, `provider`, and `policyId` (not `options.prompt`). Keyless reads require exact `policyId` when set, else unambiguous hits. `decorateSummarizer()`, `withSummaryPolicy()`, and `inheritSummarizerIdentity()` preserve identity.
 * - **Cleaning & retries:** `createProvider()` defaults capped calls to `sentences: 1`, `maxAttempts: 3`, strips `<think>`/`TL;DR:`, selects whole sentences via `firstSentences()`, and validates caps + `validateSummary` on retries/cache reads. Invalid outputs are never cached.
 * - **Publication & failures:** `createPublishedSummaries()` returns frozen `{ available: true | false }` rows. `requireMetadata: true` checks non-placeholder `model`/`prompt` before caching (`'missing-metadata'`); `onProviderError: 'throw'` throws `PublishedSummaryProviderError` on provider errors while allowing keyless misses.
 * - **Concurrency & runtime:** `summarizeBatchStrict()` defaults concurrency to `4`, deduplicates concurrent calls with ref-counted `AbortSignal` isolation, tries `summarizers` in order without global fallback, and is server-only.
 *
 * ### Transport and Cache Contract
 *
 * | API / Field | Behavior |
 * | --- | --- |
 * | `cache` vs `cacheFilePath` | Mutually exclusive persistent storage options; credentials control only `summarizers` (never swap to in-memory cache on keyless builds) |
 * | `input.text` | First `user` message in `params.messages` |
 * | `input.focus` | Added to `params.system` (`Focus on: ...`) and hashed into `summaryKey()` / `summaryContentKey()` |
 * | `options.prompt` | Provenance metadata only (never in `params.messages` or `params.system`; not hashed; recorded on fresh rows only) |
 * | `result.prompt` | Generated system instructions returned by `provider.summarize()` |
 * | Retry feedback | Appends extra `assistant`/`user` messages in `params.messages` while keeping `params.system` intact |
 * | `requireMetadata: true` | Validates non-placeholder `model` + `prompt` BEFORE cache admission and on warm/offline reads (`'missing-metadata'` on failure) |
 * | `onProviderError: 'throw'` | Throws `PublishedSummaryProviderError` on provider errors while allowing keyless `summarizers: []` / `offline: true` misses |
 * | Wrapper helpers | `decorateSummarizer()`, `withSummaryPolicy()`, `inheritSummarizerIdentity()`, `resolveSummarizerIdentity()`, `getLlmProviderConfig()` keep one cache key per content/model/policy |
 * | Unchanged output | Publish accepted `row.summary` unchanged; never apply regex sentence splitters (which break domains like `example.dev` or versions like `v2.1`) |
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
