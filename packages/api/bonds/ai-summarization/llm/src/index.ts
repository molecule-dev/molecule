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
 * @remarks
 * ### Behavioral Guarantees
 *
 * - **Persistent & offline cache:** keep `cache` or exclusive `cacheFilePath` across online and keyless/`offline: true` builds (keys control only `summarizers`). `summarizers: []` revalidates caps/`validateSummary`, keeps `model`/`prompt`, marks misses `'provider-missing' | 'offline-cache-miss'`, writes `0o600` atomically.
 * - **Identity & wrappers:** Both `summaryContentKey()` and `summaryKey()` hash `text`, `focus`, caps, `format`, and `policyId` (not `options.prompt`); only `summaryKey()` adds `model` and `provider`. Keyless reads require exact `policyId` when set. `decorateSummarizer()`, `withSummaryPolicy()`, and `inheritSummarizerIdentity()` preserve identity.
 * - **Direct `onCapFailure`:** `createProvider()` defaults to `sentences: 1`, `maxAttempts: 3`, `firstSentences()`. Default `onCapFailure: 'throw'` returns closest complete over-cap candidate (`withinCap: false`, own attempt `model`) and throws only when no usable candidate exists; `'empty'` returns `{ summary: '', withinCap: false }`.
 * - **Strict publication:** `createPublishedSummaries()`/`summarizeCachedStrict()` reject over-cap (`withinCap: false`), empty, invalid, or missing-metadata (`requireMetadata: true`) output before caching (`{ available: false, reason }`; `onProviderError: 'throw'` throws on provider errors, allowing keyless misses).
 * - **Concurrency & runtime:** `summarizeBatchStrict()` defaults concurrency to `4`, deduplicates concurrent calls with `AbortSignal` isolation, tries `summarizers` in order without global fallback, and is server-only.
 *
 * ### Transport and Cache Contract
 *
 * | API / Field | Behavior |
 * | --- | --- |
 * | `cache` vs `cacheFilePath` | Mutually exclusive persistent storage options; credentials control only `summarizers` (never swap to in-memory cache on keyless builds) |
 * | `input.text` | Sent as the first `user` message in `params.messages` (never in `params.system`) |
 * | `input.focus` & caps | Added to `params.system` (`Focus on: ...` + cap guidance) and hashed into `summaryKey()` / `summaryContentKey()` |
 * | Retry feedback | Appends `assistant`/`user` turns in later `params.messages` while keeping `params.system` unchanged |
 * | `options.prompt` | Publication provenance metadata only (distinct from `input.focus`; never in `params.messages` or `params.system`; not hashed; recorded on fresh rows only) |
 * | `result.prompt` | Generated `params.system` instructions returned by `provider.summarize()` |
 * | Direct `onCapFailure: 'throw'` (default) | Returns closest complete over-cap candidate with `withinCap: false` and that candidate's own attempt `model`. No usable candidate (empty/fragments or all rejected by `validateSummary`) throws `Error` |
 * | Direct `onCapFailure: 'empty'` | Returns `{ summary: '', withinCap: false, attempts, constraints, model?, rejectionReason?, validationError? }` without throwing or leaking over-cap text |
 * | Strict cache & publication | `summarizeCachedStrict()`, `summarizeBatchStrict()`, `createPublishedSummaries()`, and `toPublishedSummaryRecord()` still reject `withinCap: false`, empty, validator-rejected, and `requireMetadata: true` misses before cache admission (`{ available: false, reason }`; `onProviderError: 'throw'` throws `PublishedSummaryProviderError` while allowing keyless misses) |
 * | Wrapper helpers | `decorateSummarizer()`, `withSummaryPolicy()`, `inheritSummarizerIdentity()`, `resolveSummarizerIdentity()`, `getLlmProviderConfig()` keep one cache key per content/model/policy |
 * | Unchanged output | Publish accepted `row.summary` unchanged; never apply regex sentence splitters (which break domains like `example.dev` or versions like `v2.1`) |
 *
 * ### Testing State and Constraints
 *
 * Assert captured message roles, `params.system`, and structured result fields
 * (`withinCap`, `attempts`, `constraints`, `model`, `rejectionReason`,
 * `available`, `reason`, `cached`) rather than matching localized retry or
 * error prose:
 *
 * ```typescript
 * import type { AIProvider, ChatParams } from '@molecule/api-ai'
 * import { createProvider } from '@molecule/api-ai-summarization-llm'
 *
 * const seen: ChatParams[] = []
 * const ai: AIProvider = {
 *   name: 'test-ai',
 *   async *chat(params) {
 *     seen.push({ ...params, messages: [...params.messages] })
 *     const text = seen.length === 1 ? 'Too many words for a four word cap.' : 'Replicates WAL cleanly.'
 *     yield { type: 'text', content: text }
 *     yield { type: 'done', usage: { inputTokens: 8, outputTokens: 4 }, provider: { model: `m-${seen.length}` } }
 *   },
 * }
 * const res = await createProvider({ aiProvider: ai }).summarize({
 *   text: 'Nodes flush write-ahead logs.',
 *   focus: 'durability',
 *   format: 'tldr',
 *   maxWords: 4,
 *   attempts: 2,
 * })
 * console.log(seen[0]!.messages[0]!.role, seen[1]!.messages.length, res.withinCap, res.attempts, res.model, res.constraints)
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
