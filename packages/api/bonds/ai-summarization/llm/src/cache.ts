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
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

import {
  getAllProviders as getAllAIProviders,
  getProvider as getAIProvider,
} from '@molecule/api-ai'
import {
  type AISummarizationProvider,
  getProvider as getSummarizerProvider,
  requireProvider,
  resolveEffectiveConstraints,
  satisfiesSummaryCaps,
  type StrictSummary,
  type SummarizeInput,
  type SummarizeResult,
  summarizeStrict,
  type SummarizeStrictOptions,
  type SummaryUnavailableReason,
} from '@molecule/api-ai-summarization'

import { getLlmProviderConfig } from './provider-config.js'

export {
  satisfiesSummaryCaps,
  type StrictSummary,
  summarizeStrict,
  type SummarizeStrictOptions,
  type SummaryUnavailableReason,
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
   * Model- and provider-agnostic content key (`summaryContentKey(input)`) so
   * offline/keyless builds can reuse a unique validated cached summary without
   * knowing which model originally generated it.
   */
  contentKey?: string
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

/** Options for {@link summarizeCached}. */
export interface SummarizeCachedOptions {
  /** The cache to read and populate. */
  cache: SummaryCache
  /** Optional provider instance to use instead of the bonded default. */
  summarizer?: AISummarizationProvider
  /** Return cache hits only; never call a provider on miss. */
  offline?: boolean
  /**
   * Validate both cached entries on read and fresh provider outputs on write
   * against all active caps (`maxWords`, `maxCharacters`, `sentences`),
   * defaulting `onCapFailure` to `'empty'` and clearing over-cap output to `''`.
   */
  strictCap?: boolean
}

/** Result returned by {@link summarizeCached}. */
export interface SummarizeCachedResult extends SummarizeResult {
  /** `true` when served from `cache` without calling the provider. */
  cached: boolean
  /** Cache key for the resolved request (or matched offline entry). */
  key: string
  /** Actual model id reported by the provider or stored in the cache entry. */
  model?: string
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
 * Resolves the call-time and cache-key model/provider identities.
 *
 * Preserves the caller's explicit `input.model` and `input.provider` for the
 * underlying provider call while incorporating configured `aiProvider` / `model`
 * identity (from `LlmSummarizationConfig`, the bonded AI provider, or a custom
 * `AISummarizationProvider.name`) into the cache key whenever `input.provider`
 * or `input.model` is omitted.
 *
 * @param input - Caller summarize input.
 * @param options - Cache call options (`summarizer`, `offline`).
 * @returns Normalized call and cache-key identity fields.
 */
function resolveCacheKeyIdentity(
  input: SummarizeInput,
  options: { summarizer?: AISummarizationProvider; offline?: boolean },
): {
  callModel: string | undefined
  callProvider: string | undefined
  cacheModel: string | undefined
  cacheProvider: string | undefined
} {
  const callModel = normalizeModel(input.model)
  const callProvider = normalizeProvider(input.provider)
  const activeSummarizer =
    options.summarizer ?? (options.offline ? undefined : (getSummarizerProvider() ?? undefined))
  const llmConfig = getLlmProviderConfig(activeSummarizer)

  const cacheModel = callModel ?? normalizeModel(llmConfig?.model)

  let cacheProvider: string | undefined
  if (llmConfig !== undefined) {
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
    cacheProvider = callProvider ?? normalizeProvider(activeSummarizer.name)
  } else {
    cacheProvider = callProvider
  }

  return { callModel, callProvider, cacheModel, cacheProvider }
}

/**
 * The model-agnostic content key for a request: a SHA-256 of the normalized
 * text and every shape/cap option except `model` (including `maxCharacters`
 * when set). Used for offline/keyless cache lookup when no provider/model is
 * configured.
 *
 * @param input - The summarize request.
 * @returns A 64-char hex key.
 */
export function summaryContentKey(input: SummarizeInput): string {
  const maxCharacters = normalizeMaxCharacters(input.maxCharacters)
  const tuple: Array<string | number | null> = [
    input.text.replace(/\s+/g, ' ').trim(),
    input.maxWords ?? null,
    input.sentences ?? null,
    input.maxLength ?? null,
    input.format ?? null,
    input.focus ?? null,
  ]
  if (maxCharacters !== undefined) tuple.push(maxCharacters)
  return createHash('sha256').update(JSON.stringify(tuple)).digest('hex')
}

/**
 * The cache key for a request: a SHA-256 of the text (whitespace-normalized)
 * and every option that changes the answer, including `maxCharacters`,
 * `model`, and `provider` when supplied.
 *
 * @param input - The summarize request.
 * @returns A 64-char hex key.
 */
export function summaryKey(input: SummarizeInput): string {
  const maxCharacters = normalizeMaxCharacters(input.maxCharacters)
  const provider = normalizeProvider(input.provider)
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
  return createHash('sha256').update(JSON.stringify(tuple)).digest('hex')
}

/**
 * Opens (or starts) a summary cache stored at `file`.
 *
 * @param file - Path of the JSON file, e.g. `.cache/summaries.json`.
 * @returns The cache.
 */
export function createFileSummaryCache(file: string): SummaryCache {
  let data: Record<string, CachedSummary> = {}
  let lastSavedJson: string | null = null
  const serialize = (): string => JSON.stringify({ version: 1, entries: data }, null, 2) + '\n'
  if (existsSync(file)) {
    try {
      const parsed = JSON.parse(readFileSync(file, 'utf8')) as {
        entries?: Record<string, CachedSummary>
      }
      data = parsed.entries ?? {}
      lastSavedJson = serialize()
    } catch (_error) {
      // A corrupt cache file is a cold cache: every text is summarized again and save() rewrites it.
      data = {}
      lastSavedJson = null
    }
  }
  return {
    file,
    get: (key) => data[key],
    set: (key, value) => {
      data[key] = value
    },
    entries: () => ({ ...data }),
    save: () => {
      const serialized = serialize()
      if (serialized === lastSavedJson && existsSync(file)) return
      mkdirSync(dirname(file), { recursive: true })
      const tmp = `${file}.${process.pid}.${Date.now()}.tmp`
      writeFileSync(tmp, serialized, {
        mode: 0o600,
      })
      renameSync(tmp, file)
      lastSavedJson = serialized
    },
  }
}

/**
 * Summarize through the cache: a hit returns without a model call; a miss
 * summarizes and stores the result. A summary that did not meet its caps
 * (`withinCap: false`) is returned but not stored, so the next run tries again.
 *
 * Pass `offline: true` when no AI provider key is configured: cache hits still
 * return the stored summary (never bypassing the cache offline), and misses
 * return `{ summary: '', withinCap: false, cached: false, constraints, key }`
 * instead of calling a provider.
 *
 * Pass `strictCap: true` when an over-cap or unusable result must never be
 * published or crash a build: `onCapFailure` defaults to `'empty'` (unless
 * overridden on `input`), cached entries are revalidated against all active
 * caps (`maxWords`, `maxCharacters`, `sentences`), and if `withinCap === false`
 * after retries, `summary` is cleared to `''` so callers treat it as
 * unavailable rather than publishing an over-cap or truncated sentence.
 *
 * @param input - The summarize request.
 * @param options - Cache, optional provider override, offline flag, and strictCap flag.
 * @returns The result, with `cached: true` on a hit, `constraints`, `model` when known, and `key`.
 */
export async function summarizeCached(
  input: SummarizeInput,
  options: SummarizeCachedOptions,
): Promise<SummarizeCachedResult> {
  const { callModel, callProvider, cacheModel, cacheProvider } = resolveCacheKeyIdentity(
    input,
    options,
  )
  const callInput: SummarizeInput = {
    ...input,
    ...(callModel !== undefined ? { model: callModel } : { model: undefined }),
    ...(callProvider !== undefined ? { provider: callProvider } : { provider: undefined }),
  }
  const cacheKeyInput: SummarizeInput = {
    ...callInput,
    ...(cacheModel !== undefined ? { model: cacheModel } : { model: undefined }),
    ...(cacheProvider !== undefined ? { provider: cacheProvider } : { provider: undefined }),
  }
  const key = summaryKey(cacheKeyInput)
  const contentKey = summaryContentKey(cacheKeyInput)
  const originalConstraints = Object.freeze({ ...resolveEffectiveConstraints(callInput) })
  const validationCaps = Object.freeze({
    maxWords: originalConstraints.maxWords,
    maxCharacters: originalConstraints.maxCharacters,
    sentences: originalConstraints.sentences,
    format: callInput.format,
  })
  const isUsable = (entry: CachedSummary | undefined): entry is CachedSummary => {
    if (!entry || !entry.summary) return false
    if (!options.strictCap) return true
    if (entry.withinCap === false) return false
    return satisfiesSummaryCaps(entry.summary, validationCaps)
  }

  if (options.offline) {
    // When running offline without both an explicit model and provider, resolve
    // ambiguity across ALL matching entries BEFORE returning any exact-key hit.
    if (!cacheModel || !cacheProvider) {
      const matched = findOfflineCachedEntry(
        cacheKeyInput,
        key,
        contentKey,
        options.cache,
        isUsable,
      )
      if (matched) {
        const [matchedKey, entry] = matched
        const hitModel = normalizeModel(entry.model) ?? cacheModel
        return {
          summary: entry.summary,
          withinCap: options.strictCap ? true : entry.withinCap,
          constraints: { ...originalConstraints },
          ...(hitModel ? { model: hitModel } : {}),
          cached: true,
          key: matchedKey,
        }
      }
      return {
        summary: '',
        withinCap: false,
        constraints: { ...originalConstraints },
        cached: false,
        key,
      }
    }
    const hit = options.cache.get(key)
    if (isUsable(hit)) {
      const hitModel = normalizeModel(hit.model) ?? cacheModel
      return {
        summary: hit.summary,
        withinCap: options.strictCap ? true : hit.withinCap,
        constraints: { ...originalConstraints },
        ...(hitModel ? { model: hitModel } : {}),
        cached: true,
        key,
      }
    }
    return {
      summary: '',
      withinCap: false,
      constraints: { ...originalConstraints },
      cached: false,
      key,
    }
  }

  const hit = options.cache.get(key)
  if (isUsable(hit)) {
    const hitModel = normalizeModel(hit.model) ?? cacheModel
    return {
      summary: hit.summary,
      withinCap: options.strictCap ? true : hit.withinCap,
      constraints: { ...originalConstraints },
      ...(hitModel ? { model: hitModel } : {}),
      cached: true,
      key,
    }
  }

  const onCapFailure = callInput.onCapFailure ?? (options.strictCap ? 'empty' : undefined)
  const summarizeInput: SummarizeInput = {
    ...callInput,
    ...(onCapFailure ? { onCapFailure } : {}),
  }
  const result = await (options.summarizer ?? requireProvider()).summarize(summarizeInput)
  const effectiveModel = normalizeModel(result.model) ?? cacheModel
  const effectiveConstraints = options.strictCap
    ? { ...originalConstraints }
    : (result.constraints ?? { ...originalConstraints })
  const strictValid = !options.strictCap || satisfiesSummaryCaps(result.summary, validationCaps)
  const effectiveWithinCap = options.strictCap
    ? result.withinCap !== false && strictValid
    : result.withinCap
  if (effectiveWithinCap !== false && result.summary) {
    options.cache.set(key, {
      summary: result.summary,
      withinCap: effectiveWithinCap,
      ...(effectiveModel ? { model: effectiveModel } : {}),
      ...(cacheProvider ? { provider: cacheProvider } : {}),
      contentKey,
    })
  } else if (options.strictCap) {
    return {
      ...result,
      summary: '',
      withinCap: false,
      constraints: { ...originalConstraints },
      ...(effectiveModel ? { model: effectiveModel } : {}),
      cached: false,
      key,
    }
  }
  return {
    ...result,
    withinCap: effectiveWithinCap,
    constraints: effectiveConstraints,
    ...(effectiveModel ? { model: effectiveModel } : {}),
    cached: false,
    key,
  }
}

/** Options for {@link summarizeCachedStrict}. */
export interface SummarizeCachedStrictOptions {
  /** The cache to read and populate. */
  cache: SummaryCache
  /** Optional provider instance to use instead of the bonded default. */
  summarizer?: AISummarizationProvider
  /** Return validated cache hits only; never call a provider on miss. */
  offline?: boolean
}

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
  const matches: Array<[string, CachedSummary]> = []
  for (const [entryKey, entry] of Object.entries(cache.entries())) {
    if (!isUsable(entry)) continue
    const entryProvider = normalizeProvider(entry.provider)
    const entryModel = normalizeModel(entry.model)
    if (requestedProvider !== undefined) {
      const providerMatches =
        entryKey === defaultKey ||
        entryProvider === requestedProvider ||
        (entryProvider === undefined &&
          summaryKey({
            ...cacheKeyInput,
            model: requestedModel ?? entryModel,
            provider: requestedProvider,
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
        }) === entryKey
      if (!modelMatches) continue
    }
    const matchesContent =
      entryKey === defaultKey ||
      entry.contentKey === contentKey ||
      summaryKey({
        ...cacheKeyInput,
        model: requestedModel ?? entryModel,
        provider: requestedProvider ?? entryProvider,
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
  }
  return undefined
}

/**
 * Strict cached summarization returning a discriminated {@link StrictSummary}.
 *
 * Enforces `maxWords`, `maxCharacters`, and `sentences` uniformly across every
 * cache read (including keyless offline `contentKey` lookups), every retry,
 * every fallback, and the final returned value. Stale or over-cap cache
 * entries are rejected on read and never served; invalid or over-cap provider
 * outputs are never cached and return `{ available: false, reason }` instead
 * of an overlong string or an uncaught error.
 *
 * @param input - The summarize request.
 * @param options - Cache, optional provider override, and offline flag.
 * @returns Discriminated {@link StrictSummary} with `cached` and `key` metadata.
 */
export async function summarizeCachedStrict(
  input: SummarizeInput,
  options: SummarizeCachedStrictOptions,
): Promise<StrictSummary> {
  const { callModel, callProvider, cacheModel, cacheProvider } = resolveCacheKeyIdentity(
    input,
    options,
  )
  const callInput: SummarizeInput = {
    ...input,
    ...(callModel !== undefined ? { model: callModel } : { model: undefined }),
    ...(callProvider !== undefined ? { provider: callProvider } : { provider: undefined }),
  }
  const cacheKeyInput: SummarizeInput = {
    ...callInput,
    ...(cacheModel !== undefined ? { model: cacheModel } : { model: undefined }),
    ...(cacheProvider !== undefined ? { provider: cacheProvider } : { provider: undefined }),
  }
  const key = summaryKey(cacheKeyInput)
  const contentKey = summaryContentKey(cacheKeyInput)
  const originalConstraints = Object.freeze({ ...resolveEffectiveConstraints(callInput) })
  const validationCaps = Object.freeze({
    maxWords: originalConstraints.maxWords,
    maxCharacters: originalConstraints.maxCharacters,
    sentences: originalConstraints.sentences,
    format: callInput.format,
  })

  if (typeof callInput.text !== 'string' || !callInput.text.trim()) {
    return {
      available: false,
      reason: 'empty-input',
      ...(cacheModel ? { model: cacheModel } : {}),
      cached: false,
      key,
      constraints: { ...originalConstraints },
    }
  }

  const isStrictlyUsable = (entry: CachedSummary | undefined): entry is CachedSummary => {
    if (!entry || typeof entry.summary !== 'string' || !entry.summary.trim()) return false
    if (entry.withinCap === false) return false
    return satisfiesSummaryCaps(entry.summary, validationCaps)
  }

  if (options.offline) {
    if (!cacheModel || !cacheProvider) {
      const matched = findOfflineCachedEntry(
        cacheKeyInput,
        key,
        contentKey,
        options.cache,
        isStrictlyUsable,
      )
      if (matched) {
        const [matchedKey, entry] = matched
        const normalizedSummary = entry.summary.trim().replace(/\s+/g, ' ')
        const matchedModel = normalizeModel(entry.model) ?? cacheModel
        return {
          available: true,
          summary: normalizedSummary,
          ...(matchedModel ? { model: matchedModel } : {}),
          cached: true,
          key: matchedKey,
          constraints: { ...originalConstraints },
        }
      }
      return {
        available: false,
        reason: 'offline-cache-miss',
        ...(cacheModel ? { model: cacheModel } : {}),
        cached: false,
        key,
        constraints: { ...originalConstraints },
      }
    }

    const hit = options.cache.get(key)
    if (isStrictlyUsable(hit)) {
      const normalizedSummary = hit.summary.trim().replace(/\s+/g, ' ')
      const hitModel = normalizeModel(hit.model) ?? cacheModel
      return {
        available: true,
        summary: normalizedSummary,
        ...(hitModel ? { model: hitModel } : {}),
        cached: true,
        key,
        constraints: { ...originalConstraints },
      }
    }

    return {
      available: false,
      reason: 'offline-cache-miss',
      model: cacheModel,
      cached: false,
      key,
      constraints: { ...originalConstraints },
    }
  }

  const hit = options.cache.get(key)
  if (isStrictlyUsable(hit)) {
    const normalizedSummary = hit.summary.trim().replace(/\s+/g, ' ')
    const hitModel = normalizeModel(hit.model) ?? cacheModel
    return {
      available: true,
      summary: normalizedSummary,
      ...(hitModel ? { model: hitModel } : {}),
      cached: true,
      key,
      constraints: { ...originalConstraints },
    }
  }

  const strictResult = await summarizeStrict(callInput, {
    summarizer: options.summarizer,
  })
  if (!strictResult.available) {
    return {
      ...strictResult,
      cached: false,
      key,
    }
  }

  const effectiveModel = normalizeModel(strictResult.model) ?? cacheModel
  options.cache.set(key, {
    summary: strictResult.summary,
    withinCap: true,
    ...(effectiveModel ? { model: effectiveModel } : {}),
    ...(cacheProvider ? { provider: cacheProvider } : {}),
    contentKey,
  })
  return {
    ...strictResult,
    ...(effectiveModel ? { model: effectiveModel } : {}),
    cached: false,
    key,
  }
}
