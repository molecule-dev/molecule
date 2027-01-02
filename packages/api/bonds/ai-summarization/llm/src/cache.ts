/**
 * A summary cache kept in one JSON file, keyed by a hash of the text and every
 * effective option (including `maxWords`, `maxCharacters`, `sentences`, `maxLength`,
 * `format`, `focus`, and `model`), so an unchanged text is never summarized twice
 * across builds.
 *
 * Works with any bonded `ai-summarization` provider.
 *
 * @module
 */

import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'

import {
  getAllProviders as getAllAIProviders,
  getProvider as getAIProvider,
  type TokenUsage,
} from '@molecule/api-ai'
import {
  type AISummarizationProvider,
  combineSummaryPolicyIds,
  composeSummaryValidators,
  evaluateSummaryValidator,
  getProvider as getSummarizerProvider,
  isAbortError,
  normalizeSummaryPolicyId,
  requireProvider,
  resolveEffectiveConstraints,
  satisfiesSummaryCaps,
  type StrictSummary,
  type StrictSummaryUnavailable,
  type SummarizeInput,
  type SummarizeResult,
  summarizeStrict,
  type SummarizeStrictOptions,
  type SummaryUnavailableReason,
  type SummaryValidator,
  throwIfAborted,
} from '@molecule/api-ai-summarization'
import { t } from '@molecule/api-i18n'

import { normalizeValidSummaryModel } from './metadata.js'
import { resolveSummarizerIdentity } from './provider-config.js'

export {
  satisfiesSummaryCaps,
  type StrictSummary,
  summarizeStrict,
  type SummarizeStrictOptions,
  type SummaryUnavailableReason,
}

/** Failure details passed to optional `onFailure` callbacks when strict summarization is unavailable. */
export interface SummaryFailureInfo {
  /** Machine-readable reason why no compliant summary was available. */
  reason: SummaryUnavailableReason
  /** Error message when a provider threw or emitted an error event. */
  error?: string
  /** Resolved cache key for the attempted request, when available. */
  key?: string
  /** Model identity associated with the attempt, when known. */
  model?: string
  /** Total model call attempts made across retries and fallback providers, when known. */
  attempts?: number
}

/** One item to summarize in {@link summarizeBatchStrict}. */
export interface BatchSummaryItem {
  /** Stable unique identifier (for example a section id or record key). */
  id: string
  /** Summarization request for this item (overrides batch `defaults` when set). */
  input: SummarizeInput
}

/** Failure details reported for an unavailable item in {@link summarizeBatchStrict}. */
export interface BatchSummaryFailure extends SummaryFailureInfo {
  /** Identifier of the batch item that did not produce an available summary. */
  id: string
}

/**
 * Mutually exclusive summary cache storage configuration: pass either an
 * already-open {@link SummaryCache} (`cache`) or a persistent JSON path
 * (`cacheFilePath`).
 */
export type SummaryCacheTargetOptions =
  | {
      /** Open summary cache to read and populate. Mutually exclusive with `cacheFilePath`. */
      cache: SummaryCache
      /** Disallowed when `cache` is provided. */
      cacheFilePath?: never
    }
  | {
      /** Disallowed when `cacheFilePath` is provided. */
      cache?: never
      /** Persistent JSON cache path opened via {@link createFileSummaryCache}. Mutually exclusive with `cache`. */
      cacheFilePath: string
    }

/** Base options for {@link summarizeBatchStrict} excluding mutually exclusive cache selection. */
export interface SummarizeBatchStrictBaseOptions extends Omit<
  SummarizeCachedStrictBaseOptions,
  'onFailure'
> {
  /**
   * Maximum number of uncached provider calls allowed in flight concurrently
   * (positive integer; defaults to `4`). Cache hits do not consume concurrency
   * slots, and identical concurrent inputs share one in-flight call.
   */
  concurrency?: number
  /**
   * Optional default summarization controls (`format`, `maxWords`,
   * `maxCharacters`, `sentences`, `attempts`, `focus`, `model`, `provider`)
   * merged beneath each item's `input`. `focus` controls the active steering
   * instruction and participates in cache identity; `attempts` configures the
   * provider's built-in bounded cap retry loop (`maxAttempts`), so callers do
   * not need nested retry wrappers.
   */
  defaults?: Omit<SummarizeInput, 'text' | 'signal'>
  /** Optional batch-level `AbortSignal` cancelling queued and in-flight items. */
  signal?: AbortSignal
  /**
   * Optional callback invoked whenever an item resolves to
   * `{ available: false }` (for logging provider errors or cap rejections
   * without aborting unrelated items in the batch).
   */
  onFailure?: (failure: BatchSummaryFailure) => void
  /**
   * Persist the cache atomically after all batch items finish without
   * cancellation. Defaults to `false` when passing an open `cache`, or persists
   * fresh writes automatically when passing `cacheFilePath`.
   */
  saveCache?: boolean
}

/** Options for {@link summarizeBatchStrict}. Pass either `cache` or `cacheFilePath` (mutually exclusive). */
export type SummarizeBatchStrictOptions = SummarizeBatchStrictBaseOptions &
  SummaryCacheTargetOptions

const UNSAFE_OBJECT_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

interface InFlightStrictEntry {
  readonly controller: AbortController
  readonly promise: Promise<StrictSummary>
  waiters: number
}

const inFlightStrictByCache = new WeakMap<SummaryCache, Map<string, InFlightStrictEntry>>()
const providerInstanceIds = new WeakMap<AISummarizationProvider, number>()
const validatorInstanceIds = new WeakMap<SummaryValidator, number>()
let nextProviderInstanceId = 1
let nextValidatorInstanceId = 1

/** Returns a stable monotonic numeric identifier for a provider instance. */
function getProviderInstanceId(provider: AISummarizationProvider): number {
  let id = providerInstanceIds.get(provider)
  if (id === undefined) {
    id = nextProviderInstanceId++
    providerInstanceIds.set(provider, id)
  }
  return id
}

/** Returns a stable monotonic numeric identifier for a validator function instance. */
function getValidatorInstanceId(validator: SummaryValidator | undefined): number | null {
  if (!validator) return null
  let id = validatorInstanceIds.get(validator)
  if (id === undefined) {
    id = nextValidatorInstanceId++
    validatorInstanceIds.set(validator, id)
  }
  return id
}

/** Returns or initializes the per-cache map of active in-flight strict summarizations. */
function getInFlightStrictMap(cache: SummaryCache): Map<string, InFlightStrictEntry> {
  let map = inFlightStrictByCache.get(cache)
  if (!map) {
    map = new Map()
    inFlightStrictByCache.set(cache, map)
  }
  return map
}

/** Builds a standard `AbortError` from an optional `AbortSignal.reason`. */
function createLocalAbortError(reason?: unknown): Error {
  if (reason instanceof Error) return reason
  const message =
    typeof reason === 'string' && reason.trim()
      ? reason.trim()
      : 'The summarization request was aborted.'
  const error = new Error(message)
  error.name = 'AbortError'
  return error
}

/** Returns a shallow clone of a `StrictSummary`, optionally marking joined hits as cached. */
function cloneStrictSummary(result: StrictSummary, markCached: boolean): StrictSummary {
  const constraints = result.constraints ? { ...result.constraints } : undefined
  const usage = result.usage ? { ...result.usage } : undefined
  if (result.available) {
    return {
      ...result,
      ...(constraints ? { constraints } : {}),
      ...(usage ? { usage } : {}),
      cached: markCached ? true : result.cached,
    }
  }
  return {
    ...result,
    ...(constraints ? { constraints } : {}),
    ...(usage ? { usage } : {}),
    cached: false,
  }
}

/** Joins a ref-counted in-flight strict summarization while preserving per-caller `AbortSignal` isolation. */
function awaitInFlightStrict(
  entry: InFlightStrictEntry,
  inFlightMap: Map<string, InFlightStrictEntry>,
  dedupKey: string,
  signal: AbortSignal | undefined,
  isLeader: boolean,
): Promise<StrictSummary> {
  entry.waiters += 1
  if (!signal) {
    return entry.promise.then(
      (result) => {
        entry.waiters = Math.max(0, entry.waiters - 1)
        return cloneStrictSummary(result, !isLeader)
      },
      (error) => {
        entry.waiters = Math.max(0, entry.waiters - 1)
        throw error
      },
    )
  }

  return new Promise<StrictSummary>((resolve, reject) => {
    let settled = false
    const onAbort = (): void => {
      if (settled) return
      settled = true
      entry.waiters = Math.max(0, entry.waiters - 1)
      if (entry.waiters === 0) {
        if (inFlightMap.get(dedupKey) === entry) inFlightMap.delete(dedupKey)
        entry.controller.abort(signal.reason)
      }
      reject(createLocalAbortError(signal.reason))
    }

    if (signal.aborted) {
      onAbort()
      return
    }
    signal.addEventListener('abort', onAbort, { once: true })

    entry.promise.then(
      (result) => {
        if (settled) return
        settled = true
        signal.removeEventListener('abort', onAbort)
        entry.waiters = Math.max(0, entry.waiters - 1)
        resolve(cloneStrictSummary(result, !isLeader))
      },
      (error) => {
        if (settled) return
        settled = true
        signal.removeEventListener('abort', onAbort)
        entry.waiters = Math.max(0, entry.waiters - 1)
        reject(error)
      },
    )
  })
}

/** Invokes the optional `onFailure` callback when a `StrictSummary` is unavailable. */
function reportStrictFailure(
  result: StrictSummary,
  onFailure: ((failure: SummaryFailureInfo) => void) | undefined,
): void {
  if (result.available || !onFailure) return
  onFailure({
    reason: result.reason,
    ...(result.error !== undefined ? { error: result.error } : {}),
    ...(result.key !== undefined ? { key: result.key } : {}),
    ...(result.model !== undefined ? { model: result.model } : {}),
    ...(result.attempts !== undefined ? { attempts: result.attempts } : {}),
  })
}

/** Combines up to two optional `AbortSignal` instances into a single signal. */
function combineAbortSignals(
  a: AbortSignal | undefined,
  b: AbortSignal | undefined,
): AbortSignal | undefined {
  if (!a) return b
  if (!b) return a
  if (a === b) return a
  if (typeof AbortSignal.any === 'function') {
    return AbortSignal.any([a, b])
  }
  const controller = new AbortController()
  const forward = (src: AbortSignal): void => {
    if (!controller.signal.aborted) controller.abort(src.reason)
  }
  if (a.aborted) {
    forward(a)
  } else if (b.aborted) {
    forward(b)
  } else {
    a.addEventListener('abort', () => forward(a), { once: true })
    b.addEventListener('abort', () => forward(b), { once: true })
  }
  return controller.signal
}

/** One cached summary. */
export interface CachedSummary {
  summary: string
  withinCap?: boolean
  /** The model id that produced this summary, from the provider response or request. */
  model?: string
  /** Optional named AI provider identity that produced this summary. */
  provider?: string
  /**
   * Optional safe provenance metadata recording the reusable instruction/prompt
   * text or prompt identifier that produced this summary (never raw source
   * text, credentials, retry transcripts, or error payloads).
   */
  prompt?: string
  /**
   * Model- and provider-agnostic content key (`summaryContentKey(input)`) so
   * offline/keyless builds can reuse a unique validated cached summary without
   * knowing which model originally generated it.
   */
  contentKey?: string
  /** Optional stable validation policy identifier that produced this cached entry. */
  policyId?: string
  /**
   * Optional generation method distinguishing LLM-generated abstractive
   * summaries (`'abstractive'`, default when omitted) from explicitly
   * requested extractive summaries (`'extractive'`).
   */
  method?: 'abstractive' | 'extractive'
}

/** The cache: a key -> summary map persisted to a JSON file. */
export interface SummaryCache {
  /** The file the cache reads and writes. */
  readonly file: string
  get(key: string): CachedSummary | undefined
  set(key: string, value: CachedSummary): void
  /** Every entry, e.g. to publish them as a static file. */
  entries(): Record<string, CachedSummary>
  /** Writes the file (creating its directory). */
  save(): void
}

/** Base options for {@link summarizeCached} excluding mutually exclusive cache selection. */
export interface SummarizeCachedBaseOptions {
  /** Optional provider instance to use instead of the bonded default. */
  summarizer?: AISummarizationProvider
  /**
   * Optional ordered fallback list of explicit provider instances to try in
   * caller-specified order. When both `summarizer` and `summarizers` are
   * supplied, `summarizer` is tried first followed by `summarizers`
   * (deduplicating identical references). Never silently falls back to
   * unconfigured or globally bonded vendors. An explicitly empty list (`[]`,
   * with no `summarizer` and `offline` not set to `false`) still performs a
   * cache-first, network-free lookup using safe offline matching rules.
   */
  summarizers?: readonly AISummarizationProvider[]
  /**
   * Optional safe provenance metadata recorded for newly generated summaries
   * (reusable instruction/prompt text or prompt identifier; never raw source
   * text, credentials, retry transcripts, or error payloads). Warm and keyless
   * cache hits retain the historical `prompt` and `model` that originally
   * produced the cached row. Not hashed into cache keys: use `input.focus` for
   * active steering instructions that participate in cache identity and must
   * cause a cache miss when changed.
   */
  prompt?: string
  /**
   * Controls cache-only offline lookup:
   * - `true`: return validated cache hits only; never call a provider on miss.
   * - `undefined` (default): online with configured providers, or cache-first
   *   and network-free when an explicitly empty `summarizers: []` is supplied.
   * - `false`: explicitly disables the empty-`summarizers` offline cache lookup.
   */
  offline?: boolean
  /**
   * Validate both cached entries on read and fresh provider outputs on write
   * against all active caps (`maxWords`, `maxCharacters`, `sentences`),
   * defaulting `onCapFailure` to `'empty'` and clearing over-cap output to `''`.
   */
  strictCap?: boolean
  /**
   * Optional caller-supplied validation predicate evaluated alongside built-in
   * caps on both cached entries (invalid cached rows are rejected/regenerated)
   * and fresh provider outputs (rejected content is never accepted or cached).
   */
  validateSummary?: SummaryValidator
  /**
   * Optional stable policy identifier hashed into cache keys so summaries
   * produced under distinct validation policies remain isolated in cache.
   */
  policyId?: string
  /**
   * When `true`, require non-empty, non-placeholder `model` and non-empty
   * `prompt` before serving cached entries or admitting fresh results into
   * `cache`. Polluted cache rows lacking metadata are rejected on warm/offline
   * reads; fresh candidates lacking metadata return `'missing-metadata'`,
   * never write to `cache`, and fall through to subsequent `summarizers`.
   * Defaults to `false`.
   */
  requireMetadata?: boolean
  /**
   * Persist the cache atomically after admitting a fresh summary. Defaults to
   * `false` when passing an open `cache`, or `true` when passing `cacheFilePath`.
   */
  saveCache?: boolean
}

/** Options for {@link summarizeCached}. Pass either `cache` or `cacheFilePath` (mutually exclusive). */
export type SummarizeCachedOptions = SummarizeCachedBaseOptions & SummaryCacheTargetOptions

/** Result returned by {@link summarizeCached}. */
export interface SummarizeCachedResult extends SummarizeResult {
  /** `true` when served from `cache` without calling the provider. */
  cached: boolean
  /** Cache key for the resolved request (or matched offline entry). */
  key: string
  /** Actual model id reported by the provider or stored in the cache entry. */
  model?: string
  /** Optional rejection reason when strict caps, validation, or required metadata failed. */
  rejectionReason?: 'cap-exceeded' | 'invalid-output' | 'missing-metadata'
}

/**
 * Normalizes an optional model id so empty/whitespace strings behave identically
 * to an omitted model.
 *
 * @param model - Optional model id.
 * @returns Trimmed non-empty model id, or `undefined`.
 */
function normalizeModel(model: string | undefined): string | undefined {
  const trimmed = model?.trim()
  return trimmed ? trimmed : undefined
}

/**
 * Normalizes an optional provider id so empty/whitespace strings behave
 * identically to an omitted provider.
 *
 * @param provider - Optional provider id.
 * @returns Trimmed non-empty provider id, or `undefined`.
 */
function normalizeProvider(provider: string | undefined): string | undefined {
  const trimmed = provider?.trim()
  return trimmed ? trimmed : undefined
}

/**
 * Normalizes optional safe prompt provenance metadata so blank or non-string
 * values behave identically to an omitted prompt.
 *
 * @param prompt - Optional reusable instruction text or prompt identifier.
 * @returns Trimmed non-empty string, or `undefined`.
 */
function normalizePrompt(prompt: unknown): string | undefined {
  if (typeof prompt !== 'string') return undefined
  const trimmed = prompt.trim()
  return trimmed ? trimmed : undefined
}

/**
 * Normalizes optional summary generation method metadata.
 *
 * @param method - Optional generation method stored on a result or cache entry.
 * @returns `'abstractive'`, `'extractive'`, or `undefined`.
 */
function normalizeMethod(method: unknown): 'abstractive' | 'extractive' | undefined {
  return method === 'abstractive' || method === 'extractive' ? method : undefined
}

/**
 * Resolves explicit caller-provided summarizers in priority order while
 * deduplicating identical provider references.
 *
 * @param options - Options containing optional `summarizer` and/or `summarizers`.
 * @returns Deduplicated explicit provider list in caller-specified order.
 */
function resolveExplicitSummarizers(options: {
  summarizer?: AISummarizationProvider
  summarizers?: readonly AISummarizationProvider[]
}): AISummarizationProvider[] {
  const ordered: AISummarizationProvider[] = []
  const seen = new Set<AISummarizationProvider>()
  const add = (candidate: AISummarizationProvider | undefined): void => {
    if (!candidate || seen.has(candidate)) return
    seen.add(candidate)
    ordered.push(candidate)
  }
  add(options.summarizer)
  if (options.summarizers) {
    for (const candidate of options.summarizers) {
      add(candidate)
    }
  }
  return ordered
}

/**
 * Sums two optional token usage records across ordered fallback calls.
 *
 * @param a - Running total.
 * @param b - Next candidate's usage.
 * @returns Combined token usage, or whichever is defined.
 */
function sumTokenUsage(a?: TokenUsage, b?: TokenUsage): TokenUsage | undefined {
  if (!a) return b
  if (!b) return a
  return {
    ...a,
    inputTokens: a.inputTokens + b.inputTokens,
    outputTokens: a.outputTokens + b.outputTokens,
  }
}

/**
 * Normalizes an optional positive character cap for cache key hashing.
 *
 * @param value - Optional `maxCharacters` input.
 * @returns Positive integer character cap, or `undefined`.
 */
function normalizeMaxCharacters(value: number | undefined): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? Math.floor(value)
    : undefined
}

/**
 * Resolves the effective provider identity for the currently bonded default AI
 * provider when neither `input.provider` nor `config.aiProvider` is set.
 *
 * @returns Bonded AI provider name (or single named bond key), or `undefined`.
 */
function resolveBondedAIProviderIdentity(): string | undefined {
  const ai = getAIProvider()
  if (!ai) return undefined
  const named = getAllAIProviders()
  if (named.size === 1) {
    const firstEntry = named.entries().next().value
    if (firstEntry && firstEntry[1] === ai) {
      return normalizeProvider(firstEntry[0]) ?? normalizeProvider(ai.name)
    }
  }
  return normalizeProvider(ai.name)
}

/**
 * Resolves the call-time and cache-key model, provider, policy, validator, and
 * retry identities across direct and decorated providers.
 *
 * Preserves the caller's explicit `input.model` and `input.provider` for the
 * underlying provider call while incorporating configured `aiProvider`,
 * `model`, `policyId`, `validateSummary`, and `maxAttempts` identity (walking
 * any supported provider decoration chain via `resolveSummarizerIdentity`, the
 * bonded AI provider, or a custom `AISummarizationProvider.name`) into the
 * cache key whenever `input.provider` or `input.model` is omitted.
 *
 * @param input - Caller summarize input.
 * @param options - Cache call options (`summarizer`, `offline`, `policyId`, `validateSummary`).
 * @returns Normalized call and cache-key identity fields plus composed validator/retry budget.
 */
function resolveCacheKeyIdentity(
  input: SummarizeInput,
  options: {
    summarizer?: AISummarizationProvider
    offline?: boolean
    allowBonded?: boolean
    policyId?: string
    validateSummary?: SummaryValidator
  },
): {
  callModel: string | undefined
  callProvider: string | undefined
  cacheModel: string | undefined
  cacheProvider: string | undefined
  cachePolicyId: string | undefined
  validateSummary: SummaryValidator | undefined
  maxAttempts: number | undefined
} {
  const callModel = normalizeModel(input.model)
  const callProvider = normalizeProvider(input.provider)
  const allowBonded = options.allowBonded ?? !options.offline
  const activeSummarizer =
    options.summarizer ?? (allowBonded ? (getSummarizerProvider() ?? undefined) : undefined)
  const resolved = resolveSummarizerIdentity(activeSummarizer)
  const llmConfig = resolved.llmConfig

  const cacheModel = callModel ?? normalizeModel(resolved.model)

  let cacheProvider: string | undefined
  if (resolved.provider !== undefined) {
    cacheProvider = normalizeProvider(resolved.provider)
  } else if (llmConfig !== undefined) {
    if (llmConfig.aiProvider && typeof llmConfig.aiProvider === 'object') {
      cacheProvider = normalizeProvider(llmConfig.aiProvider.name) ?? callProvider
    } else if (callProvider !== undefined) {
      cacheProvider = callProvider
    } else if (typeof llmConfig.aiProvider === 'string') {
      cacheProvider = normalizeProvider(llmConfig.aiProvider)
    } else if (!options.offline) {
      cacheProvider = resolveBondedAIProviderIdentity()
    }
  } else if (activeSummarizer !== undefined) {
    cacheProvider =
      callProvider ??
      normalizeProvider(resolved.rootProvider?.name) ??
      normalizeProvider(activeSummarizer.name)
  } else {
    cacheProvider = callProvider
  }

  const cachePolicyId = combineSummaryPolicyIds(resolved.policyId, options.policyId, input.policyId)
  const validateSummary = composeSummaryValidators(
    resolved.validateSummary,
    options.validateSummary,
    input.validateSummary,
  )
  const maxAttempts = input.attempts ?? resolved.maxAttempts

  return {
    callModel,
    callProvider,
    cacheModel,
    cacheProvider,
    cachePolicyId,
    validateSummary,
    maxAttempts,
  }
}

/**
 * The model-agnostic content key for a request: a SHA-256 of the normalized
 * text and every shape/cap option except `model` (including `maxCharacters`
 * and `policyId` when set). Used for offline/keyless cache lookup when no
 * provider/model is configured.
 *
 * @param input - The summarize request.
 * @returns A 64-char hex key.
 */
export function summaryContentKey(input: SummarizeInput): string {
  const maxCharacters = normalizeMaxCharacters(input.maxCharacters)
  const policyId = normalizeSummaryPolicyId(input.policyId)
  const tuple: Array<string | number | null | Record<string, string>> = [
    input.text.replace(/\s+/g, ' ').trim(),
    input.maxWords ?? null,
    input.sentences ?? null,
    input.maxLength ?? null,
    input.format ?? null,
    input.focus ?? null,
  ]
  if (maxCharacters !== undefined) tuple.push(maxCharacters)
  if (policyId !== undefined) tuple.push({ policyId })
  return createHash('sha256').update(JSON.stringify(tuple)).digest('hex')
}

/**
 * The cache key for a request: a SHA-256 of the text (whitespace-normalized)
 * and every option that changes the answer, including `maxCharacters`,
 * `model`, `provider`, and `policyId` when supplied.
 *
 * @param input - The summarize request.
 * @returns A 64-char hex key.
 */
export function summaryKey(input: SummarizeInput): string {
  const maxCharacters = normalizeMaxCharacters(input.maxCharacters)
  const provider = normalizeProvider(input.provider)
  const policyId = normalizeSummaryPolicyId(input.policyId)
  const tuple: Array<string | number | null | Record<string, string>> = [
    input.text.replace(/\s+/g, ' ').trim(),
    input.maxWords ?? null,
    input.sentences ?? null,
    input.maxLength ?? null,
    input.format ?? null,
    input.focus ?? null,
    normalizeModel(input.model) ?? null,
  ]
  if (maxCharacters !== undefined) tuple.push(maxCharacters)
  if (provider !== undefined) tuple.push({ provider })
  if (policyId !== undefined) tuple.push({ policyId })
  return createHash('sha256').update(JSON.stringify(tuple)).digest('hex')
}

/** Validates mutually exclusive `cache` vs `cacheFilePath` and opens a persistent file cache when needed. */
function resolveSummaryCacheTarget(
  options: { cache?: SummaryCache; cacheFilePath?: string },
  callerName: string,
): { readonly cache: SummaryCache; readonly openedFromFilePath: boolean } {
  const hasCache = options.cache !== undefined
  const hasFilePath = options.cacheFilePath !== undefined
  if (hasCache && hasFilePath) {
    throw new RangeError(`${callerName} accepts either "cache" or "cacheFilePath", not both.`)
  }
  if (!hasCache && !hasFilePath) {
    throw new RangeError(`${callerName} requires either "cache" or "cacheFilePath".`)
  }
  if (hasFilePath) {
    const raw = options.cacheFilePath
    const trimmed = typeof raw === 'string' ? raw.trim() : ''
    if (!trimmed) {
      throw new RangeError(`${callerName} "cacheFilePath" must be a non-empty file path.`)
    }
    if (trimmed === ':memory:') {
      throw new RangeError(
        `${callerName} "cacheFilePath" must be a filesystem path, not ":memory:".`,
      )
    }
    return { cache: createFileSummaryCache(trimmed), openedFromFilePath: true }
  }
  return { cache: options.cache!, openedFromFilePath: false }
}

const fileSaveQueues = new Map<string, Promise<void>>()
let globalTmpSeq = 0

/** Normalizes a filesystem cache path for per-file write serialization. */
function normalizeCacheFilePath(filePath: string): string {
  return resolve(filePath.trim())
}

/** Serializes cache persistence per normalized file path across concurrent callers. */
async function enqueueFileSave(filePath: string, persist: () => void): Promise<void> {
  const queueKey = normalizeCacheFilePath(filePath)
  const previous = fileSaveQueues.get(queueKey) ?? Promise.resolve()
  const current: Promise<void> = previous
    .catch((_error) => {
      // Intentional noop: isolate prior persistence failures so subsequent writers on the same path still serialize.
    })
    .then(() => {
      persist()
    })
    .finally(() => {
      if (fileSaveQueues.get(queueKey) === current) {
        fileSaveQueues.delete(queueKey)
      }
    })
  fileSaveQueues.set(queueKey, current)
  await current
}

/** Persists a summary cache through the per-path write queue when file-backed. */
async function persistCache(cache: SummaryCache): Promise<void> {
  const trimmed = typeof cache.file === 'string' ? cache.file.trim() : ''
  if (!trimmed || trimmed === ':memory:') {
    cache.save()
    return
  }
  await enqueueFileSave(trimmed, () => {
    cache.save()
  })
}

/** Reads and validates existing summary entries from a cache JSON file on disk. */
function readDiskCacheEntries(filePath: string): {
  readonly exists: boolean
  readonly entries: Record<string, CachedSummary>
  readonly malformed: boolean
} {
  if (!existsSync(filePath)) {
    return { exists: false, entries: {}, malformed: false }
  }
  try {
    const parsed: unknown = JSON.parse(readFileSync(filePath, 'utf8'))
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { exists: true, entries: {}, malformed: true }
    }
    const rawEntries = (parsed as { entries?: unknown }).entries
    if (!rawEntries || typeof rawEntries !== 'object' || Array.isArray(rawEntries)) {
      return { exists: true, entries: {}, malformed: true }
    }
    const entries: Record<string, CachedSummary> = {}
    let droppedMalformed = false
    for (const [entryKey, rawEntry] of Object.entries(rawEntries as Record<string, unknown>)) {
      if (UNSAFE_OBJECT_KEYS.has(entryKey)) {
        droppedMalformed = true
        continue
      }
      if (
        rawEntry &&
        typeof rawEntry === 'object' &&
        !Array.isArray(rawEntry) &&
        typeof (rawEntry as { summary?: unknown }).summary === 'string'
      ) {
        entries[entryKey] = rawEntry as CachedSummary
      } else {
        droppedMalformed = true
      }
    }
    return { exists: true, entries, malformed: droppedMalformed }
  } catch (_error) {
    // A corrupt cache file is a cold cache: every text is summarized again and save() rewrites it.
    return { exists: true, entries: {}, malformed: true }
  }
}

/**
 * Opens (or starts) a summary cache stored at `file`.
 *
 * @param file - Path of the JSON file, e.g. `.cache/summaries.json`.
 * @returns The cache.
 */
export function createFileSummaryCache(file: string): SummaryCache {
  const trimmedFile = typeof file === 'string' ? file.trim() : ''
  if (!trimmedFile) {
    throw new RangeError('createFileSummaryCache requires a non-empty file path.')
  }
  if (trimmedFile === ':memory:') {
    throw new RangeError('createFileSummaryCache requires a filesystem path, not ":memory:".')
  }
  const serialize = (entries: Record<string, CachedSummary>): string =>
    JSON.stringify({ version: 1, entries }, null, 2) + '\n'
  const initial = readDiskCacheEntries(file)
  let data: Record<string, CachedSummary> = { ...initial.entries }
  const dirtyEntries = new Map<string, CachedSummary>()
  let hadMalformedDiskContent = initial.malformed
  let lastSavedJson: string | null = initial.exists && !initial.malformed ? serialize(data) : null
  return {
    file,
    get: (key) => data[key],
    set: (key, value) => {
      if (UNSAFE_OBJECT_KEYS.has(key)) return
      data[key] = value
      dirtyEntries.set(key, value)
    },
    entries: () => ({ ...data }),
    save: () => {
      if (
        dirtyEntries.size === 0 &&
        !hadMalformedDiskContent &&
        lastSavedJson !== null &&
        existsSync(file)
      ) {
        return
      }
      const latestDisk = readDiskCacheEntries(file)
      const merged: Record<string, CachedSummary> = latestDisk.exists
        ? { ...latestDisk.entries }
        : { ...data }
      for (const [dirtyKey, dirtyValue] of dirtyEntries) {
        merged[dirtyKey] = dirtyValue
      }
      const serialized = serialize(merged)
      if (
        latestDisk.exists &&
        !latestDisk.malformed &&
        !hadMalformedDiskContent &&
        serialized === serialize(latestDisk.entries)
      ) {
        data = merged
        dirtyEntries.clear()
        lastSavedJson = serialized
        return
      }
      mkdirSync(dirname(file), { recursive: true })
      globalTmpSeq += 1
      const tmp = `${file}.${process.pid}.${Date.now()}.${globalTmpSeq}.tmp`
      try {
        writeFileSync(tmp, serialized, {
          mode: 0o600,
        })
        renameSync(tmp, file)
        data = merged
        dirtyEntries.clear()
        hadMalformedDiskContent = false
        lastSavedJson = serialized
      } catch (error) {
        try {
          rmSync(tmp, { force: true })
        } catch (_cleanupError) {
          // Best-effort cleanup of temp file before rethrowing the write/rename error.
        }
        throw error
      }
    },
  }
}

/**
 * Summarizes through a cache (hits skip provider calls; `withinCap: false`
 * results are not stored). `offline: true` serves cache hits and returns empty
 * misses without calling a provider; `strictCap: true` revalidates cached rows
 * and clears over-cap results to `''`.
 *
 * @param input - The summarize request.
 * @param options - Cache, optional provider(s), `offline`, and `strictCap`.
 * @returns Cached or fresh summary with `cached`, `constraints`, `model`, and `key`.
 */
export async function summarizeCached(
  input: SummarizeInput,
  options: SummarizeCachedOptions,
): Promise<SummarizeCachedResult> {
  const { cache, openedFromFilePath } = resolveSummaryCacheTarget(options, 'summarizeCached')
  throwIfAborted(input.signal)

  const hasExplicit = options.summarizer !== undefined || options.summarizers !== undefined
  const explicitSummarizers = hasExplicit ? resolveExplicitSummarizers(options) : []
  const callModel = normalizeModel(input.model)
  const callProvider = normalizeProvider(input.provider)
  const callerPrompt = normalizePrompt(options.prompt)
  const baseCallInput: SummarizeInput = {
    ...input,
    ...(callModel !== undefined ? { model: callModel } : { model: undefined }),
    ...(callProvider !== undefined ? { provider: callProvider } : { provider: undefined }),
  }
  const originalConstraints = Object.freeze({ ...resolveEffectiveConstraints(baseCallInput) })
  const validationCaps = Object.freeze({
    maxWords: originalConstraints.maxWords,
    maxCharacters: originalConstraints.maxCharacters,
    sentences: originalConstraints.sentences,
    format: baseCallInput.format,
  })
  const makeIsUsable =
    (
      validator: SummaryValidator | undefined,
      cacheModel: string | undefined,
      cachePolicyId: string | undefined,
    ) =>
    (entry: CachedSummary | undefined): entry is CachedSummary => {
      if (!entry || !entry.summary) return false
      const normalized = entry.summary.trim().replace(/\s+/g, ' ')
      if (!normalized) return false
      if (options.strictCap) {
        if (entry.withinCap === false) return false
        if (!satisfiesSummaryCaps(normalized, validationCaps)) return false
      }
      if (options.requireMetadata === true) {
        if (!normalizeValidSummaryModel(entry.model)) return false
        if (!normalizePrompt(entry.prompt)) return false
      }
      if (validator) {
        if (entry.withinCap === false) return false
        const checked = evaluateSummaryValidator(validator, normalized, {
          constraints: { ...originalConstraints },
          text: baseCallInput.text,
          format: baseCallInput.format,
          focus: baseCallInput.focus,
          model: normalizeModel(entry.model) ?? cacheModel,
          policyId: cachePolicyId ?? normalizeSummaryPolicyId(entry.policyId),
          source: 'cached',
        })
        if (!checked.valid) return false
      }
      return true
    }

  const buildIdentityFor = (
    summarizer: AISummarizationProvider | undefined,
    offline: boolean,
    allowBonded = !hasExplicit && !offline,
  ): {
    callModel: string | undefined
    callProvider: string | undefined
    cacheModel: string | undefined
    cacheProvider: string | undefined
    cachePolicyId: string | undefined
    validateSummary: SummaryValidator | undefined
    maxAttempts: number | undefined
    cacheKeyInput: SummarizeInput
    contentKey: string
    key: string
  } => {
    const identity = resolveCacheKeyIdentity(input, {
      summarizer,
      offline,
      allowBonded,
      policyId: options.policyId,
      validateSummary: options.validateSummary,
    })
    const cacheKeyInput: SummarizeInput = {
      ...baseCallInput,
      ...(identity.cacheModel !== undefined
        ? { model: identity.cacheModel }
        : { model: undefined }),
      ...(identity.cacheProvider !== undefined
        ? { provider: identity.cacheProvider }
        : { provider: undefined }),
      ...(identity.cachePolicyId !== undefined
        ? { policyId: identity.cachePolicyId }
        : { policyId: undefined }),
    }
    return {
      ...identity,
      cacheKeyInput,
      contentKey: summaryContentKey(cacheKeyInput),
      key: summaryKey(cacheKeyInput),
    }
  }

  const hitResult = (
    entry: CachedSummary,
    matchedKey: string,
    cacheModel: string | undefined,
  ): SummarizeCachedResult => {
    const hitModel =
      options.requireMetadata === true
        ? normalizeValidSummaryModel(entry.model)
        : (normalizeModel(entry.model) ?? cacheModel)
    const hitPrompt = normalizePrompt(entry.prompt)
    const hitMethod = normalizeMethod(entry.method)
    return {
      summary: entry.summary,
      withinCap: options.strictCap ? true : entry.withinCap,
      constraints: { ...originalConstraints },
      ...(hitModel ? { model: hitModel } : {}),
      ...(hitPrompt ? { prompt: hitPrompt } : {}),
      ...(hitMethod ? { method: hitMethod } : {}),
      cached: true,
      key: matchedKey,
    }
  }

  const implicitEmptyOffline =
    hasExplicit && explicitSummarizers.length === 0 && options.offline !== false

  if (options.offline || implicitEmptyOffline) {
    const offlineTargets: Array<AISummarizationProvider | undefined> =
      explicitSummarizers.length > 0 ? explicitSummarizers : [undefined]
    let fallbackKey = ''
    for (const target of offlineTargets) {
      const {
        cacheModel,
        cacheProvider,
        cachePolicyId,
        validateSummary,
        cacheKeyInput,
        contentKey,
        key,
      } = buildIdentityFor(target, true, false)
      const isUsable = makeIsUsable(validateSummary, cacheModel, cachePolicyId)
      if (!fallbackKey) fallbackKey = key
      if (!cacheModel || !cacheProvider) {
        const matched = findOfflineCachedEntry(cacheKeyInput, key, contentKey, cache, isUsable)
        if (matched) return hitResult(matched[1], matched[0], cacheModel)
        continue
      }
      const hit = cache.get(key)
      if (isUsable(hit)) return hitResult(hit, key, cacheModel)
    }
    if (options.offline) {
      return {
        summary: '',
        withinCap: false,
        constraints: { ...originalConstraints },
        cached: false,
        key: fallbackKey,
      }
    }
  }

  const candidates: AISummarizationProvider[] = hasExplicit
    ? explicitSummarizers
    : (() => {
        const bonded = getSummarizerProvider()
        return bonded ? [bonded] : []
      })()

  if (candidates.length === 0) {
    if (!hasExplicit) {
      const { cacheModel, cachePolicyId, validateSummary, key } = buildIdentityFor(undefined, false)
      const isUsable = makeIsUsable(validateSummary, cacheModel, cachePolicyId)
      const hit = cache.get(key)
      if (isUsable(hit)) return hitResult(hit, key, cacheModel)
      // Preserve requireProvider() error semantics when unbonded and cache misses.
      requireProvider()
    }
    throw Object.assign(
      new Error(
        t('ai-summarization.error.noProvider', undefined, {
          defaultValue:
            'AI summarization provider not configured. Bond an AI summarization provider first.',
        }),
      ),
      { errorKey: 'ai-summarization.error.noProvider' },
    )
  }

  const onCapFailure = baseCallInput.onCapFailure ?? (options.strictCap ? 'empty' : undefined)
  let lastError: unknown
  let hasLastError = false
  let lastFallbackResult: SummarizeCachedResult | undefined

  for (const candidate of candidates) {
    throwIfAborted(baseCallInput.signal)
    const {
      cacheModel,
      cacheProvider,
      cachePolicyId,
      validateSummary,
      maxAttempts,
      contentKey,
      key,
    } = buildIdentityFor(candidate, false)
    const isUsable = makeIsUsable(validateSummary, cacheModel, cachePolicyId)
    const hit = cache.get(key)
    if (isUsable(hit)) return hitResult(hit, key, cacheModel)

    const summarizeInput: SummarizeInput = {
      ...baseCallInput,
      ...(maxAttempts !== undefined ? { attempts: maxAttempts } : {}),
      ...(validateSummary ? { validateSummary } : {}),
      ...(cachePolicyId !== undefined ? { policyId: cachePolicyId } : {}),
      ...(onCapFailure ? { onCapFailure } : {}),
    }
    let result: SummarizeResult
    try {
      result = await candidate.summarize(summarizeInput)
    } catch (error) {
      if (isAbortError(error, baseCallInput.signal)) {
        if (baseCallInput.signal?.aborted) throwIfAborted(baseCallInput.signal)
        throw error
      }
      lastError = error
      hasLastError = true
      continue
    }

    throwIfAborted(baseCallInput.signal)

    const rawEffectiveModel = normalizeModel(result.model) ?? cacheModel
    const validEffectiveModel = normalizeValidSummaryModel(rawEffectiveModel)
    const effectivePrompt = callerPrompt ?? normalizePrompt(result.prompt)
    const effectiveConstraints = options.strictCap
      ? { ...originalConstraints }
      : (result.constraints ?? { ...originalConstraints })
    const normalizedSummary =
      typeof result.summary === 'string' ? result.summary.trim().replace(/\s+/g, ' ') : ''
    const strictValid =
      !options.strictCap || satisfiesSummaryCaps(normalizedSummary, validationCaps)
    const validatorCheck = evaluateSummaryValidator(validateSummary, normalizedSummary, {
      constraints: effectiveConstraints,
      text: baseCallInput.text,
      format: baseCallInput.format,
      focus: baseCallInput.focus,
      model: rawEffectiveModel,
      policyId: cachePolicyId,
      source: 'fresh',
    })
    const effectiveWithinCap =
      options.strictCap || validateSummary
        ? result.withinCap !== false && strictValid && validatorCheck.valid
        : result.withinCap
    if (effectiveWithinCap !== false && normalizedSummary) {
      if (options.requireMetadata === true && (!validEffectiveModel || !effectivePrompt)) {
        const missing: string[] = []
        if (!validEffectiveModel) {
          missing.push(
            rawEffectiveModel ? `model (received placeholder "${rawEffectiveModel}")` : 'model',
          )
        }
        if (!effectivePrompt) {
          missing.push('prompt')
        }
        const rejected: SummarizeCachedResult = {
          ...result,
          summary: '',
          withinCap: false,
          constraints: { ...originalConstraints },
          rejectionReason: 'missing-metadata',
          validationError: `Summary is missing required ${missing.join(' and ')} metadata`,
          cached: false,
          key,
        }
        if (validEffectiveModel) {
          rejected.model = validEffectiveModel
        } else {
          delete rejected.model
        }
        delete rejected.prompt
        lastFallbackResult = rejected
        continue
      }
      const admittedModel =
        options.requireMetadata === true ? validEffectiveModel : rawEffectiveModel
      const effectiveMethod = normalizeMethod(result.method)
      cache.set(key, {
        summary: result.summary,
        withinCap: effectiveWithinCap,
        ...(admittedModel ? { model: admittedModel } : {}),
        ...(cacheProvider ? { provider: cacheProvider } : {}),
        ...(effectivePrompt ? { prompt: effectivePrompt } : {}),
        ...(cachePolicyId ? { policyId: cachePolicyId } : {}),
        ...(effectiveMethod ? { method: effectiveMethod } : {}),
        contentKey,
      })
      if (options.saveCache === true || (options.saveCache === undefined && openedFromFilePath)) {
        await persistCache(cache)
      }
      const accepted: SummarizeCachedResult = {
        ...result,
        withinCap: effectiveWithinCap,
        constraints: effectiveConstraints,
        ...(admittedModel ? { model: admittedModel } : {}),
        ...(effectivePrompt ? { prompt: effectivePrompt } : {}),
        ...(effectiveMethod ? { method: effectiveMethod } : {}),
        cached: false,
        key,
      }
      if (!admittedModel) delete accepted.model
      if (!effectivePrompt) delete accepted.prompt
      return accepted
    }

    if (options.strictCap || !validatorCheck.valid) {
      const fallbackModel =
        options.requireMetadata === true ? validEffectiveModel : rawEffectiveModel
      lastFallbackResult = {
        ...result,
        summary: '',
        withinCap: false,
        constraints: { ...originalConstraints },
        ...(fallbackModel ? { model: fallbackModel } : {}),
        ...(!validatorCheck.valid
          ? {
              rejectionReason: 'invalid-output' as const,
              ...(validatorCheck.reason ? { validationError: validatorCheck.reason } : {}),
            }
          : {}),
        cached: false,
        key,
      }
      if (!fallbackModel) delete lastFallbackResult.model
      delete lastFallbackResult.prompt
    } else if (options.requireMetadata === true && (!validEffectiveModel || !effectivePrompt)) {
      const missing: string[] = []
      if (!validEffectiveModel) {
        missing.push(
          rawEffectiveModel ? `model (received placeholder "${rawEffectiveModel}")` : 'model',
        )
      }
      if (!effectivePrompt) {
        missing.push('prompt')
      }
      lastFallbackResult = {
        ...result,
        summary: '',
        withinCap: false,
        constraints: { ...originalConstraints },
        rejectionReason: 'missing-metadata',
        validationError: `Summary is missing required ${missing.join(' and ')} metadata`,
        cached: false,
        key,
      }
      if (validEffectiveModel) {
        lastFallbackResult.model = validEffectiveModel
      } else {
        delete lastFallbackResult.model
      }
      delete lastFallbackResult.prompt
    } else {
      lastFallbackResult = {
        ...result,
        withinCap: effectiveWithinCap,
        constraints: effectiveConstraints,
        ...(rawEffectiveModel ? { model: rawEffectiveModel } : {}),
        cached: false,
        key,
      }
      if (!rawEffectiveModel) delete lastFallbackResult.model
    }
  }

  if (lastFallbackResult) return lastFallbackResult
  if (hasLastError) throw lastError
  const fallback = buildIdentityFor(candidates[0], false)
  return {
    summary: '',
    withinCap: false,
    constraints: { ...originalConstraints },
    cached: false,
    key: fallback.key,
  }
}

/** Base options for {@link summarizeCachedStrict} excluding mutually exclusive cache selection. */
export interface SummarizeCachedStrictBaseOptions {
  /** Optional provider instance to use instead of the bonded default. */
  summarizer?: AISummarizationProvider
  /**
   * Optional ordered fallback list of explicit provider instances to try in
   * caller-specified order. When both `summarizer` and `summarizers` are
   * supplied, `summarizer` is tried first followed by `summarizers`
   * (deduplicating identical references). Passing `summarizers` disables
   * silent fallback to unconfigured or globally bonded providers.
   *
   * Passing an explicitly empty list (`summarizers: []`, with no `summarizer`
   * and `offline` not set to `false`) is cache-first and network-free by
   * default: it resolves offline identity without consulting any globally
   * bonded provider, reuses a unique validated cached summary via safe offline
   * matching rules (rejecting ambiguous conflicting entries), and returns
   * `{ available: false, reason: 'provider-missing' }` on miss or ambiguity.
   */
  summarizers?: readonly AISummarizationProvider[]
  /**
   * Optional safe provenance metadata recorded for newly generated summaries
   * (reusable instruction/prompt text or prompt identifier; never raw source
   * text, credentials, retry transcripts, or error payloads). Warm and keyless
   * cache hits retain the historical `prompt` and `model` that originally
   * produced the cached row. Not hashed into cache keys: use `input.focus` for
   * active steering instructions that participate in cache identity and must
   * cause a cache miss when changed.
   */
  prompt?: string
  /**
   * Controls cache-only offline lookup:
   * - `true`: return validated cache hits only; never call a provider on miss
   *   (returns `'offline-cache-miss'` on miss or conflicting entries).
   * - `undefined` (default): online with configured providers, or cache-first
   *   and network-free when an explicitly empty `summarizers: []` is supplied
   *   (returns `'provider-missing'` on miss or conflicting entries).
   * - `false`: explicitly requests online-only mode, disabling the
   *   empty-`summarizers` offline cache lookup.
   */
  offline?: boolean
  /**
   * Optional callback invoked whenever the call resolves to
   * `{ available: false }` (for logging provider errors or cap rejections).
   */
  onFailure?: (failure: SummaryFailureInfo) => void
  /**
   * Optional caller-supplied summary validation predicate evaluated alongside
   * built-in caps on both cached entries (invalid cached rows are rejected and
   * regenerated online) and fresh provider outputs (rejected content is never
   * accepted or cached).
   */
  validateSummary?: SummaryValidator
  /**
   * Optional stable policy identifier hashed into cache keys so summaries
   * produced under distinct validation policies remain isolated in cache.
   */
  policyId?: string
  /**
   * When `true`, require non-empty, non-placeholder `model` and non-empty
   * `prompt` before serving cached entries or admitting fresh results into
   * `cache`. Polluted cache rows lacking metadata are rejected on warm/offline
   * reads; fresh candidates lacking metadata return `'missing-metadata'`,
   * never write to `cache`, and fall through to subsequent `summarizers`.
   * Defaults to `false`.
   */
  requireMetadata?: boolean
  /**
   * Persist the cache atomically after admitting a fresh summary. Defaults to
   * `false` when passing an open `cache`, or `true` when passing `cacheFilePath`.
   */
  saveCache?: boolean
}

/** Options for {@link summarizeCachedStrict}. Pass either `cache` or `cacheFilePath` (mutually exclusive). */
export type SummarizeCachedStrictOptions = SummarizeCachedStrictBaseOptions &
  SummaryCacheTargetOptions

/**
 * Finds a unique strictly usable cached summary matching `contentKey` (or
 * multiple entries with identical summary text) for model-less offline builds.
 *
 * Checks ALL matching entries (including the default model-less key) so an
 * exact default-key hit can never bypass ambiguity detection when conflicting
 * model/provider entries also exist for the same content.
 *
 * @param normalizedInput - Summarization input with normalized model/provider fields.
 * @param defaultKey - Exact key for `normalizedInput` (with omitted model).
 * @param contentKey - Model- and provider-agnostic content hash key.
 * @param cache - Summary cache to inspect.
 * @param isUsable - Validation predicate applied to every candidate entry.
 * @returns Matched `[key, entry]` pair, or `undefined` on miss or ambiguity.
 */
function findOfflineCachedEntry(
  cacheKeyInput: SummarizeInput,
  defaultKey: string,
  contentKey: string,
  cache: SummaryCache,
  isUsable: (entry: CachedSummary | undefined) => entry is CachedSummary,
): [string, CachedSummary] | undefined {
  const requestedModel = normalizeModel(cacheKeyInput.model)
  const requestedProvider = normalizeProvider(cacheKeyInput.provider)
  const requestedPolicyId = normalizeSummaryPolicyId(cacheKeyInput.policyId)
  const matches: Array<[string, CachedSummary]> = []
  for (const [entryKey, entry] of Object.entries(cache.entries())) {
    if (!isUsable(entry)) continue
    const entryProvider = normalizeProvider(entry.provider)
    const entryModel = normalizeModel(entry.model)
    const entryPolicyId = normalizeSummaryPolicyId(entry.policyId)
    if (requestedPolicyId !== undefined && requestedPolicyId !== entryPolicyId) continue
    if (requestedProvider !== undefined) {
      const providerMatches =
        entryKey === defaultKey ||
        entryProvider === requestedProvider ||
        (entryProvider === undefined &&
          summaryKey({
            ...cacheKeyInput,
            model: requestedModel ?? entryModel,
            provider: requestedProvider,
            policyId: requestedPolicyId ?? entryPolicyId,
          }) === entryKey)
      if (!providerMatches) continue
    }
    if (requestedModel !== undefined) {
      const modelMatches =
        entryKey === defaultKey ||
        entryModel === requestedModel ||
        summaryKey({
          ...cacheKeyInput,
          model: requestedModel,
          provider: requestedProvider ?? entryProvider,
          policyId: requestedPolicyId ?? entryPolicyId,
        }) === entryKey
      if (!modelMatches) continue
    }
    const effectivePolicyId = requestedPolicyId ?? entryPolicyId
    const effectiveContentKey =
      effectivePolicyId === requestedPolicyId
        ? contentKey
        : summaryContentKey({
            ...cacheKeyInput,
            policyId: effectivePolicyId,
          })
    const matchesContent =
      entryKey === defaultKey ||
      entry.contentKey === effectiveContentKey ||
      summaryKey({
        ...cacheKeyInput,
        model: requestedModel ?? entryModel,
        provider: requestedProvider ?? entryProvider,
        policyId: effectivePolicyId,
      }) === entryKey
    if (matchesContent) {
      matches.push([entryKey, entry])
    }
  }
  if (matches.length === 1) return matches[0]
  if (matches.length > 1) {
    const distinctSummaries = new Set(matches.map(([, m]) => m.summary.trim().replace(/\s+/g, ' ')))
    if (distinctSummaries.size === 1) {
      return matches.find(([k]) => k === defaultKey) ?? matches[0]
    }
    // When a thin caller wrapper copied `inner.name` ('llm') without `inheritSummarizerIdentity`,
    // the cache can hold one entry under the specific AI provider (e.g. 'deepseek') and one under
    // the generic 'llm' bond label for the exact same model and policy. Resolve to the unique
    // specific-provider entry while keeping distinct models, distinct policies, or two distinct
    // named vendors strictly ambiguous (fail-closed).
    const models = new Set(matches.map(([, m]) => normalizeModel(m.model)).filter(Boolean))
    const policies = new Set(matches.map(([, m]) => normalizeSummaryPolicyId(m.policyId) ?? ''))
    if (
      models.size === 1 &&
      policies.size === 1 &&
      matches.every(([, m]) => Boolean(normalizeModel(m.model)))
    ) {
      const specificProviderMatches = matches.filter(([, m]) => {
        const p = normalizeProvider(m.provider)
        return p !== undefined && p !== 'llm'
      })
      const nonSpecificMatches = matches.filter(([, m]) => {
        const p = normalizeProvider(m.provider)
        return p === undefined || p === 'llm'
      })
      if (
        specificProviderMatches.length === 1 &&
        nonSpecificMatches.length === matches.length - 1
      ) {
        return specificProviderMatches[0]
      }
    }
  }
  return undefined
}

/**
 * Strict cached summarization returning a discriminated {@link StrictSummary}.
 * Revalidates `maxWords`, `maxCharacters`, `sentences`, and `validateSummary`
 * on cache reads and retries; never caches invalid outputs. `summarizers: []`
 * (`offline !== false`) or `offline: true` runs keyless lookup without global
 * fallback.
 *
 * @param input - The summarize request.
 * @param options - Cache, providers, `prompt` metadata, and `offline`.
 * @returns Discriminated {@link StrictSummary} with `cached` and `key`.
 */
export async function summarizeCachedStrict(
  input: SummarizeInput,
  options: SummarizeCachedStrictOptions,
): Promise<StrictSummary> {
  const { cache, openedFromFilePath } = resolveSummaryCacheTarget(options, 'summarizeCachedStrict')
  throwIfAborted(input.signal)

  const hasExplicit = options.summarizer !== undefined || options.summarizers !== undefined
  const explicitSummarizers = hasExplicit ? resolveExplicitSummarizers(options) : []
  const implicitEmptyOffline =
    hasExplicit && explicitSummarizers.length === 0 && options.offline !== false
  const isOfflineLookup = options.offline === true || implicitEmptyOffline
  const allowBondedFallback = !hasExplicit && !options.offline
  const callModel = normalizeModel(input.model)
  const callProvider = normalizeProvider(input.provider)
  const callInput: SummarizeInput = {
    ...input,
    ...(callModel !== undefined ? { model: callModel } : { model: undefined }),
    ...(callProvider !== undefined ? { provider: callProvider } : { provider: undefined }),
  }
  const baseValidator = composeSummaryValidators(options.validateSummary, callInput.validateSummary)
  const originalConstraints = Object.freeze({
    ...resolveEffectiveConstraints({
      ...callInput,
      ...(baseValidator ? { validateSummary: baseValidator } : {}),
    }),
  })
  const validationCaps = Object.freeze({
    maxWords: originalConstraints.maxWords,
    maxCharacters: originalConstraints.maxCharacters,
    sentences: originalConstraints.sentences,
    format: callInput.format,
  })

  const buildIdentityFor = (
    summarizer: AISummarizationProvider | undefined,
    offline: boolean,
    allowBonded = allowBondedFallback,
  ): {
    callModel: string | undefined
    callProvider: string | undefined
    cacheModel: string | undefined
    cacheProvider: string | undefined
    cachePolicyId: string | undefined
    validateSummary: SummaryValidator | undefined
    maxAttempts: number | undefined
    cacheKeyInput: SummarizeInput
    contentKey: string
    key: string
  } => {
    const identity = resolveCacheKeyIdentity(input, {
      summarizer,
      offline,
      allowBonded,
      policyId: options.policyId,
      validateSummary: options.validateSummary,
    })
    const cacheKeyInput: SummarizeInput = {
      ...callInput,
      ...(identity.cacheModel !== undefined
        ? { model: identity.cacheModel }
        : { model: undefined }),
      ...(identity.cacheProvider !== undefined
        ? { provider: identity.cacheProvider }
        : { provider: undefined }),
      ...(identity.cachePolicyId !== undefined
        ? { policyId: identity.cachePolicyId }
        : { policyId: undefined }),
    }
    return {
      ...identity,
      cacheKeyInput,
      contentKey: summaryContentKey(cacheKeyInput),
      key: summaryKey(cacheKeyInput),
    }
  }

  // Resolve offline/explicit identity BEFORE ever consulting a globally bonded provider.
  const primaryIdentity = buildIdentityFor(
    explicitSummarizers[0],
    isOfflineLookup,
    allowBondedFallback,
  )

  if (typeof callInput.text !== 'string' || !callInput.text.trim()) {
    const emptyResult: StrictSummary = {
      available: false,
      reason: 'empty-input',
      ...(primaryIdentity.cacheModel ? { model: primaryIdentity.cacheModel } : {}),
      cached: false,
      key: primaryIdentity.key,
      constraints: { ...originalConstraints },
    }
    reportStrictFailure(emptyResult, options.onFailure)
    return emptyResult
  }

  const makeIsStrictlyUsable =
    (
      validator: SummaryValidator | undefined,
      cacheModel: string | undefined,
      cachePolicyId: string | undefined,
    ) =>
    (entry: CachedSummary | undefined): entry is CachedSummary => {
      if (!entry || typeof entry.summary !== 'string' || !entry.summary.trim()) return false
      if (entry.withinCap === false) return false
      const normalized = entry.summary.trim().replace(/\s+/g, ' ')
      if (!satisfiesSummaryCaps(normalized, validationCaps)) return false
      if (options.requireMetadata === true) {
        if (!normalizeValidSummaryModel(entry.model)) return false
        if (!normalizePrompt(entry.prompt)) return false
      }
      if (validator) {
        const checked = evaluateSummaryValidator(validator, normalized, {
          constraints: { ...originalConstraints },
          text: callInput.text,
          format: callInput.format,
          focus: callInput.focus,
          model: normalizeModel(entry.model) ?? cacheModel,
          policyId: cachePolicyId ?? normalizeSummaryPolicyId(entry.policyId),
          source: 'cached',
        })
        if (!checked.valid) return false
      }
      return true
    }

  const strictHitResult = (
    entry: CachedSummary,
    matchedKey: string,
    cacheModel: string | undefined,
  ): StrictSummary => {
    const normalizedSummary = entry.summary.trim().replace(/\s+/g, ' ')
    const matchedModel =
      options.requireMetadata === true
        ? normalizeValidSummaryModel(entry.model)
        : (normalizeModel(entry.model) ?? cacheModel)
    const matchedPrompt = normalizePrompt(entry.prompt)
    const matchedMethod = normalizeMethod(entry.method)
    return {
      available: true,
      summary: normalizedSummary,
      ...(matchedModel ? { model: matchedModel } : {}),
      ...(matchedPrompt ? { prompt: matchedPrompt } : {}),
      ...(matchedMethod ? { method: matchedMethod } : {}),
      cached: true,
      key: matchedKey,
      constraints: { ...originalConstraints },
    }
  }

  if (isOfflineLookup) {
    const offlineTargets: Array<AISummarizationProvider | undefined> =
      explicitSummarizers.length > 0 ? explicitSummarizers : [undefined]
    let fallbackKey = primaryIdentity.key
    let fallbackModel = primaryIdentity.cacheModel
    for (const target of offlineTargets) {
      const {
        cacheModel,
        cacheProvider,
        cachePolicyId,
        validateSummary,
        cacheKeyInput,
        contentKey,
        key,
      } = buildIdentityFor(target, true, false)
      const isStrictlyUsable = makeIsStrictlyUsable(validateSummary, cacheModel, cachePolicyId)
      if (!fallbackKey) {
        fallbackKey = key
        fallbackModel = cacheModel
      }
      if (!cacheModel || !cacheProvider) {
        const matched = findOfflineCachedEntry(
          cacheKeyInput,
          key,
          contentKey,
          cache,
          isStrictlyUsable,
        )
        if (matched) return strictHitResult(matched[1], matched[0], cacheModel)
        continue
      }
      const hit = cache.get(key)
      if (isStrictlyUsable(hit)) return strictHitResult(hit, key, cacheModel)
    }

    const offlineMiss: StrictSummary = {
      available: false,
      reason: options.offline ? 'offline-cache-miss' : 'provider-missing',
      ...(fallbackModel ? { model: fallbackModel } : {}),
      cached: false,
      key: fallbackKey,
      constraints: { ...originalConstraints },
    }
    reportStrictFailure(offlineMiss, options.onFailure)
    return offlineMiss
  }

  const candidates: AISummarizationProvider[] = hasExplicit
    ? explicitSummarizers
    : (() => {
        const bonded = getSummarizerProvider()
        return bonded ? [bonded] : []
      })()

  if (candidates.length === 0) {
    if (!hasExplicit) {
      const isStrictlyUsable = makeIsStrictlyUsable(
        primaryIdentity.validateSummary,
        primaryIdentity.cacheModel,
        primaryIdentity.cachePolicyId,
      )
      const hit = cache.get(primaryIdentity.key)
      if (isStrictlyUsable(hit)) {
        return strictHitResult(hit, primaryIdentity.key, primaryIdentity.cacheModel)
      }
    }
    const missingProvider: StrictSummary = {
      available: false,
      reason: 'provider-missing',
      ...(primaryIdentity.cacheModel ? { model: primaryIdentity.cacheModel } : {}),
      cached: false,
      key: primaryIdentity.key,
      constraints: { ...originalConstraints },
    }
    reportStrictFailure(missingProvider, options.onFailure)
    return missingProvider
  }

  // Immediate cache hit on the highest-priority candidate skips in-flight coordination.
  const firstCandidateIdentity = buildIdentityFor(candidates[0], false)
  const firstIsStrictlyUsable = makeIsStrictlyUsable(
    firstCandidateIdentity.validateSummary,
    firstCandidateIdentity.cacheModel,
    firstCandidateIdentity.cachePolicyId,
  )
  const firstHit = cache.get(firstCandidateIdentity.key)
  if (firstIsStrictlyUsable(firstHit)) {
    return strictHitResult(firstHit, firstCandidateIdentity.key, firstCandidateIdentity.cacheModel)
  }

  // Deduplicate identical concurrent online requests per cache instance while
  // preserving per-caller AbortSignal isolation via a ref-counted controller.
  const inFlightMap = getInFlightStrictMap(cache)
  const candidateIds = candidates.map((candidate) => getProviderInstanceId(candidate))
  const dedupKey = JSON.stringify([
    candidateIds,
    summaryKey({
      ...callInput,
      ...(firstCandidateIdentity.cachePolicyId !== undefined
        ? { policyId: firstCandidateIdentity.cachePolicyId }
        : {}),
    }),
    firstCandidateIdentity.maxAttempts ?? originalConstraints.maxAttempts ?? null,
    normalizePrompt(options.prompt) ?? null,
    Boolean(options.requireMetadata),
    getValidatorInstanceId(options.validateSummary),
    getValidatorInstanceId(callInput.validateSummary),
  ])

  const existingInFlight = inFlightMap.get(dedupKey)
  if (existingInFlight) {
    const joinedResult = await awaitInFlightStrict(
      existingInFlight,
      inFlightMap,
      dedupKey,
      callInput.signal,
      false,
    )
    reportStrictFailure(joinedResult, options.onFailure)
    return joinedResult
  }

  const controller = new AbortController()
  const runOnline = async (): Promise<StrictSummary> => {
    let totalAttempts: number | undefined
    let totalUsage: TokenUsage | undefined
    let lastFailure: StrictSummaryUnavailable | undefined
    let lastNonMissingFailure: StrictSummaryUnavailable | undefined

    for (const candidate of candidates) {
      throwIfAborted(controller.signal)
      const {
        cacheModel,
        cacheProvider,
        cachePolicyId,
        validateSummary,
        maxAttempts,
        contentKey,
        key,
      } = buildIdentityFor(candidate, false)
      const isStrictlyUsable = makeIsStrictlyUsable(validateSummary, cacheModel, cachePolicyId)
      const hit = cache.get(key)
      if (isStrictlyUsable(hit)) return strictHitResult(hit, key, cacheModel)

      const strictResult = await summarizeStrict(
        {
          ...callInput,
          ...(maxAttempts !== undefined ? { attempts: maxAttempts } : {}),
          signal: controller.signal,
        },
        {
          summarizer: candidate,
          ...(options.prompt !== undefined ? { prompt: options.prompt } : {}),
          ...(options.requireMetadata !== undefined
            ? { requireMetadata: options.requireMetadata }
            : {}),
          ...(validateSummary ? { validateSummary } : {}),
          ...(cachePolicyId !== undefined ? { policyId: cachePolicyId } : {}),
        },
      )
      throwIfAborted(controller.signal)

      if (typeof strictResult.attempts === 'number' && Number.isFinite(strictResult.attempts)) {
        totalAttempts = (totalAttempts ?? 0) + strictResult.attempts
      }
      totalUsage = sumTokenUsage(totalUsage, strictResult.usage)

      if (strictResult.available) {
        const normalizedSummary = strictResult.summary.trim().replace(/\s+/g, ' ')
        const rawEffectiveModel = normalizeModel(strictResult.model) ?? cacheModel
        const validEffectiveModel = normalizeValidSummaryModel(rawEffectiveModel)
        const effectivePrompt = normalizePrompt(strictResult.prompt)
        const effectiveMethod = normalizeMethod(strictResult.method)

        // Verify full publication eligibility (caps, validator, metadata) BEFORE admitting to cache.
        if (!normalizedSummary || !satisfiesSummaryCaps(normalizedSummary, validationCaps)) {
          const failure: StrictSummaryUnavailable = {
            available: false,
            reason: 'cap-exceeded',
            ...(validEffectiveModel ? { model: validEffectiveModel } : {}),
            cached: false,
            key,
            constraints: { ...originalConstraints },
          }
          lastFailure = failure
          lastNonMissingFailure = failure
          continue
        }

        if (validateSummary) {
          const checked = evaluateSummaryValidator(validateSummary, normalizedSummary, {
            constraints: { ...originalConstraints },
            text: callInput.text,
            format: callInput.format,
            focus: callInput.focus,
            model: rawEffectiveModel,
            policyId: cachePolicyId,
            source: 'fresh',
          })
          if (!checked.valid) {
            const failure: StrictSummaryUnavailable = {
              available: false,
              reason: 'invalid-output',
              ...(validEffectiveModel ? { model: validEffectiveModel } : {}),
              cached: false,
              key,
              constraints: { ...originalConstraints },
              ...(checked.reason ? { error: checked.reason } : {}),
            }
            lastFailure = failure
            lastNonMissingFailure = failure
            continue
          }
        }

        if (options.requireMetadata === true && (!validEffectiveModel || !effectivePrompt)) {
          const missing: string[] = []
          if (!validEffectiveModel) {
            missing.push(
              rawEffectiveModel ? `model (received placeholder "${rawEffectiveModel}")` : 'model',
            )
          }
          if (!effectivePrompt) {
            missing.push('prompt')
          }
          const failure: StrictSummaryUnavailable = {
            available: false,
            reason: 'missing-metadata',
            ...(validEffectiveModel ? { model: validEffectiveModel } : {}),
            cached: false,
            key,
            constraints: { ...originalConstraints },
            error: `Summary is missing required ${missing.join(' and ')} metadata`,
          }
          lastFailure = failure
          lastNonMissingFailure = failure
          continue
        }

        const admittedModel =
          options.requireMetadata === true ? validEffectiveModel : rawEffectiveModel
        cache.set(key, {
          summary: normalizedSummary,
          withinCap: true,
          ...(admittedModel ? { model: admittedModel } : {}),
          ...(cacheProvider ? { provider: cacheProvider } : {}),
          ...(effectivePrompt ? { prompt: effectivePrompt } : {}),
          ...(cachePolicyId ? { policyId: cachePolicyId } : {}),
          ...(effectiveMethod ? { method: effectiveMethod } : {}),
          contentKey,
        })
        if (options.saveCache === true || (options.saveCache === undefined && openedFromFilePath)) {
          await persistCache(cache)
        }
        return {
          ...strictResult,
          summary: normalizedSummary,
          ...(admittedModel ? { model: admittedModel } : {}),
          ...(effectivePrompt ? { prompt: effectivePrompt } : {}),
          ...(effectiveMethod ? { method: effectiveMethod } : {}),
          ...(totalAttempts !== undefined ? { attempts: totalAttempts } : {}),
          ...(totalUsage ? { usage: totalUsage } : {}),
          cached: false,
          key,
        }
      }

      const failure: StrictSummaryUnavailable = {
        ...strictResult,
        cached: false,
        key,
      }
      lastFailure = failure
      if (failure.reason !== 'provider-missing') lastNonMissingFailure = failure
    }

    const chosen = lastNonMissingFailure ?? lastFailure
    return {
      available: false,
      reason: chosen?.reason ?? 'provider-missing',
      ...(chosen?.model ? { model: chosen.model } : {}),
      cached: false,
      key: chosen?.key ?? primaryIdentity.key,
      ...(totalAttempts !== undefined ? { attempts: totalAttempts } : {}),
      constraints: { ...originalConstraints },
      ...(totalUsage ? { usage: totalUsage } : {}),
      ...(chosen?.error ? { error: chosen.error } : {}),
    }
  }

  const entry: InFlightStrictEntry = {
    controller,
    promise: runOnline(),
    waiters: 0,
  }
  inFlightMap.set(dedupKey, entry)
  // Clean up the in-flight entry and absorb any rejection on the derived chain
  // so cancelling all waiters never triggers an unhandled rejection.
  entry.promise
    .finally(() => {
      if (inFlightMap.get(dedupKey) === entry) inFlightMap.delete(dedupKey)
    })
    .catch((_error) => {
      // Intentional noop: caller promises handle rejection; this absorbs cancellations on the cleanup chain.
    })

  const result = await awaitInFlightStrict(entry, inFlightMap, dedupKey, callInput.signal, true)
  reportStrictFailure(result, options.onFailure)
  return result
}

/**
 * Summarizes a batch via {@link summarizeCachedStrict} with bounded concurrency
 * (default `4`), in-flight deduplication, ref-counted `AbortSignal` isolation,
 * explicit provider/keyless-cache support, and `onFailure` callbacks.
 *
 * @param items - Ordered `{ id, input }` entries to summarize.
 * @param options - Cache, concurrency, providers, defaults, signal, and callbacks.
 * @returns Map of `id -> StrictSummary` in caller input order.
 */
export async function summarizeBatchStrict(
  items: readonly BatchSummaryItem[],
  options: SummarizeBatchStrictOptions,
): Promise<Record<string, StrictSummary>> {
  const { cache, openedFromFilePath } = resolveSummaryCacheTarget(options, 'summarizeBatchStrict')
  throwIfAborted(options.signal)

  const rawConcurrency = options.concurrency ?? 4
  if (
    typeof rawConcurrency !== 'number' ||
    !Number.isFinite(rawConcurrency) ||
    Math.floor(rawConcurrency) < 1
  ) {
    throw new RangeError('summarizeBatchStrict concurrency must be a positive integer')
  }
  const concurrency = Math.floor(rawConcurrency)

  const seenIds = new Set<string>()
  const normalizedItems: Array<{ id: string; input: SummarizeInput; hasOwnSignal: boolean }> = []
  for (const item of items) {
    const id = typeof item.id === 'string' ? item.id.trim() : ''
    if (!id || UNSAFE_OBJECT_KEYS.has(id)) {
      throw new Error(`Invalid batch summary item id: ${JSON.stringify(item.id)}`)
    }
    if (seenIds.has(id)) {
      throw new Error(`Duplicate batch summary item id "${id}"`)
    }
    seenIds.add(id)
    const mergedInput: SummarizeInput = {
      ...(options.defaults ?? {}),
      ...item.input,
      signal: combineAbortSignals(options.signal, item.input.signal),
    }
    normalizedItems.push({
      id,
      input: mergedInput,
      hasOwnSignal: item.input.signal !== undefined,
    })
  }

  if (normalizedItems.length === 0) {
    return {}
  }

  // Group identical batch items that share the same batch signal so duplicate
  // inputs do not occupy multiple concurrency slots. Items with per-item
  // signals still deduplicate in-flight inside summarizeCachedStrict.
  interface BatchTask {
    leader: { id: string; input: SummarizeInput }
    followers: Array<{ id: string }>
  }
  const tasks: BatchTask[] = []
  const groupByKey = new Map<string, BatchTask>()

  for (const entry of normalizedItems) {
    if (!entry.hasOwnSignal) {
      const constraints = resolveEffectiveConstraints(entry.input)
      const groupKey = JSON.stringify([
        summaryKey(entry.input),
        constraints.maxAttempts ?? null,
        getValidatorInstanceId(entry.input.validateSummary),
      ])
      const existing = groupByKey.get(groupKey)
      if (existing) {
        existing.followers.push({ id: entry.id })
        continue
      }
      const task: BatchTask = { leader: { id: entry.id, input: entry.input }, followers: [] }
      groupByKey.set(groupKey, task)
      tasks.push(task)
    } else {
      tasks.push({ leader: { id: entry.id, input: entry.input }, followers: [] })
    }
  }

  const perIdResults = new Map<string, StrictSummary>()
  let wroteFreshEntry = false
  const innerOptions: SummarizeCachedStrictOptions = {
    cache,
    ...(options.summarizer !== undefined ? { summarizer: options.summarizer } : {}),
    ...(options.summarizers !== undefined ? { summarizers: options.summarizers } : {}),
    ...(options.prompt !== undefined ? { prompt: options.prompt } : {}),
    ...(options.offline !== undefined ? { offline: options.offline } : {}),
    ...(options.requireMetadata !== undefined ? { requireMetadata: options.requireMetadata } : {}),
    ...(options.validateSummary !== undefined ? { validateSummary: options.validateSummary } : {}),
    ...(options.policyId !== undefined ? { policyId: options.policyId } : {}),
  }

  let nextTaskIndex = 0
  let firstAbortError: unknown
  let hasAbortError = false

  const worker = async (): Promise<void> => {
    while (!hasAbortError) {
      if (options.signal?.aborted) {
        hasAbortError = true
        firstAbortError = createLocalAbortError(options.signal.reason)
        return
      }
      const idx = nextTaskIndex++
      if (idx >= tasks.length) return
      const task = tasks[idx]!
      try {
        const result = await summarizeCachedStrict(task.leader.input, innerOptions)
        if (result.available && !result.cached) {
          wroteFreshEntry = true
        }
        perIdResults.set(task.leader.id, result)
        if (!result.available && options.onFailure) {
          options.onFailure({
            id: task.leader.id,
            reason: result.reason,
            ...(result.error !== undefined ? { error: result.error } : {}),
            ...(result.key !== undefined ? { key: result.key } : {}),
            ...(result.model !== undefined ? { model: result.model } : {}),
            ...(result.attempts !== undefined ? { attempts: result.attempts } : {}),
          })
        }
        for (const follower of task.followers) {
          const cloned = cloneStrictSummary(result, result.available)
          perIdResults.set(follower.id, cloned)
          if (!cloned.available && options.onFailure) {
            options.onFailure({
              id: follower.id,
              reason: cloned.reason,
              ...(cloned.error !== undefined ? { error: cloned.error } : {}),
              ...(cloned.key !== undefined ? { key: cloned.key } : {}),
              ...(cloned.model !== undefined ? { model: cloned.model } : {}),
              ...(cloned.attempts !== undefined ? { attempts: cloned.attempts } : {}),
            })
          }
        }
      } catch (error) {
        if (!hasAbortError) {
          hasAbortError = true
          firstAbortError = error
        }
        return
      }
    }
  }

  const workerCount = Math.min(concurrency, tasks.length)
  await Promise.all(Array.from({ length: workerCount }, () => worker()))

  if (hasAbortError) {
    throw firstAbortError
  }
  throwIfAborted(options.signal)

  const ordered: Record<string, StrictSummary> = {}
  for (const entry of normalizedItems) {
    ordered[entry.id] = perIdResults.get(entry.id)!
  }
  if (
    wroteFreshEntry &&
    (options.saveCache === true || (options.saveCache === undefined && openedFromFilePath))
  ) {
    await persistCache(cache)
  }
  return ordered
}
