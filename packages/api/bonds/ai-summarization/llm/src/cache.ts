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
  type TokenUsage,
} from '@molecule/api-ai'
import {
  type AISummarizationProvider,
  getProvider as getSummarizerProvider,
  isAbortError,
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
  throwIfAborted,
} from '@molecule/api-ai-summarization'
import { t } from '@molecule/api-i18n'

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
   * Optional safe provenance metadata recording the reusable instruction/prompt
   * text or prompt identifier (never raw source text, credentials, retry
   * transcripts, or error payloads). Not hashed into cache keys (use
   * `input.focus` when prompt steering should produce a distinct cache entry).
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
  options: { summarizer?: AISummarizationProvider; offline?: boolean; allowBonded?: boolean },
): {
  callModel: string | undefined
  callProvider: string | undefined
  cacheModel: string | undefined
  cacheProvider: string | undefined
} {
  const callModel = normalizeModel(input.model)
  const callProvider = normalizeProvider(input.provider)
  const allowBonded = options.allowBonded ?? !options.offline
  const activeSummarizer =
    options.summarizer ?? (allowBonded ? (getSummarizerProvider() ?? undefined) : undefined)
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
  const contentKey = summaryContentKey(baseCallInput)
  const originalConstraints = Object.freeze({ ...resolveEffectiveConstraints(baseCallInput) })
  const validationCaps = Object.freeze({
    maxWords: originalConstraints.maxWords,
    maxCharacters: originalConstraints.maxCharacters,
    sentences: originalConstraints.sentences,
    format: baseCallInput.format,
  })
  const isUsable = (entry: CachedSummary | undefined): entry is CachedSummary => {
    if (!entry || !entry.summary) return false
    if (!options.strictCap) return true
    if (entry.withinCap === false) return false
    return satisfiesSummaryCaps(entry.summary, validationCaps)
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
    cacheKeyInput: SummarizeInput
    key: string
  } => {
    const identity = resolveCacheKeyIdentity(input, { summarizer, offline, allowBonded })
    const cacheKeyInput: SummarizeInput = {
      ...baseCallInput,
      ...(identity.cacheModel !== undefined
        ? { model: identity.cacheModel }
        : { model: undefined }),
      ...(identity.cacheProvider !== undefined
        ? { provider: identity.cacheProvider }
        : { provider: undefined }),
    }
    return { ...identity, cacheKeyInput, key: summaryKey(cacheKeyInput) }
  }

  const hitResult = (
    entry: CachedSummary,
    matchedKey: string,
    cacheModel: string | undefined,
  ): SummarizeCachedResult => {
    const hitModel = normalizeModel(entry.model) ?? cacheModel
    const hitPrompt = normalizePrompt(entry.prompt)
    return {
      summary: entry.summary,
      withinCap: options.strictCap ? true : entry.withinCap,
      constraints: { ...originalConstraints },
      ...(hitModel ? { model: hitModel } : {}),
      ...(hitPrompt ? { prompt: hitPrompt } : {}),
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
      const { cacheModel, cacheProvider, cacheKeyInput, key } = buildIdentityFor(
        target,
        true,
        false,
      )
      if (!fallbackKey) fallbackKey = key
      if (!cacheModel || !cacheProvider) {
        const matched = findOfflineCachedEntry(
          cacheKeyInput,
          key,
          contentKey,
          options.cache,
          isUsable,
        )
        if (matched) return hitResult(matched[1], matched[0], cacheModel)
        continue
      }
      const hit = options.cache.get(key)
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
      const { cacheModel, key } = buildIdentityFor(undefined, false)
      const hit = options.cache.get(key)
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
    const { cacheModel, cacheProvider, key } = buildIdentityFor(candidate, false)
    const hit = options.cache.get(key)
    if (isUsable(hit)) return hitResult(hit, key, cacheModel)

    const summarizeInput: SummarizeInput = {
      ...baseCallInput,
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

    const effectiveModel = normalizeModel(result.model) ?? cacheModel
    const effectiveConstraints = options.strictCap
      ? { ...originalConstraints }
      : (result.constraints ?? { ...originalConstraints })
    const strictValid = !options.strictCap || satisfiesSummaryCaps(result.summary, validationCaps)
    const effectiveWithinCap = options.strictCap
      ? result.withinCap !== false && strictValid
      : result.withinCap
    if (effectiveWithinCap !== false && result.summary) {
      const effectivePrompt = callerPrompt ?? normalizePrompt(result.prompt)
      options.cache.set(key, {
        summary: result.summary,
        withinCap: effectiveWithinCap,
        ...(effectiveModel ? { model: effectiveModel } : {}),
        ...(cacheProvider ? { provider: cacheProvider } : {}),
        ...(effectivePrompt ? { prompt: effectivePrompt } : {}),
        contentKey,
      })
      return {
        ...result,
        withinCap: effectiveWithinCap,
        constraints: effectiveConstraints,
        ...(effectiveModel ? { model: effectiveModel } : {}),
        ...(effectivePrompt ? { prompt: effectivePrompt } : {}),
        cached: false,
        key,
      }
    }

    if (options.strictCap) {
      lastFallbackResult = {
        ...result,
        summary: '',
        withinCap: false,
        constraints: { ...originalConstraints },
        ...(effectiveModel ? { model: effectiveModel } : {}),
        cached: false,
        key,
      }
      delete lastFallbackResult.prompt
    } else {
      lastFallbackResult = {
        ...result,
        withinCap: effectiveWithinCap,
        constraints: effectiveConstraints,
        ...(effectiveModel ? { model: effectiveModel } : {}),
        cached: false,
        key,
      }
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

/** Options for {@link summarizeCachedStrict}. */
export interface SummarizeCachedStrictOptions {
  /** The cache to read and populate. */
  cache: SummaryCache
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
   * Optional safe provenance metadata recording the reusable instruction/prompt
   * text or prompt identifier (never raw source text, credentials, retry
   * transcripts, or error payloads). Not hashed into cache keys (use
   * `input.focus` when prompt steering should produce a distinct cache entry).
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
 * Enforces `maxWords`, `maxCharacters` (trimmed Unicode code points), and
 * `sentences` (up to `N` complete sentences, defaulting to `1` in capped mode)
 * uniformly across every cache read (including keyless offline `contentKey`
 * lookups), every retry, every explicit fallback in `options.summarizers`, and
 * the final returned value. Stale or over-cap cache entries are rejected on
 * read and never served; invalid or over-cap provider outputs are never cached
 * and return `{ available: false, reason }` instead of an overlong string or an
 * uncaught error. Caller cancellation via `input.signal` is preserved and never
 * falls through to subsequent providers or writes to cache.
 *
 * An explicitly empty `options.summarizers: []` (with no `summarizer` and
 * `options.offline` not set to `false`) is cache-first and network-free by
 * default: it resolves offline identity without consulting any globally bonded
 * provider, returns a unique validated cached summary when present, rejects
 * ambiguous conflicting entries, and returns `{ available: false, reason:
 * 'provider-missing' }` on miss or ambiguity. Pass `offline: true` to force
 * cache-only lookup returning `'offline-cache-miss'` on miss, or pass
 * `offline: false` with `summarizers: []` to opt out of offline cache fallback.
 *
 * Each provider in `options.summarizers` uses its own isolated `summaryKey()`
 * (incorporating provider and model identity) and records optional safe
 * `prompt` provenance metadata on `CachedSummary` and the `available: true`
 * return branch.
 *
 * @param input - The summarize request.
 * @param options - Cache, optional provider(s), safe prompt provenance, and offline flag.
 * @returns Discriminated {@link StrictSummary} with `cached` and `key` metadata.
 */
export async function summarizeCachedStrict(
  input: SummarizeInput,
  options: SummarizeCachedStrictOptions,
): Promise<StrictSummary> {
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
  const contentKey = summaryContentKey(callInput)
  const originalConstraints = Object.freeze({ ...resolveEffectiveConstraints(callInput) })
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
    cacheKeyInput: SummarizeInput
    key: string
  } => {
    const identity = resolveCacheKeyIdentity(input, { summarizer, offline, allowBonded })
    const cacheKeyInput: SummarizeInput = {
      ...callInput,
      ...(identity.cacheModel !== undefined
        ? { model: identity.cacheModel }
        : { model: undefined }),
      ...(identity.cacheProvider !== undefined
        ? { provider: identity.cacheProvider }
        : { provider: undefined }),
    }
    return { ...identity, cacheKeyInput, key: summaryKey(cacheKeyInput) }
  }

  // Resolve offline/explicit identity BEFORE ever consulting a globally bonded provider.
  const primaryIdentity = buildIdentityFor(
    explicitSummarizers[0],
    isOfflineLookup,
    allowBondedFallback,
  )

  if (typeof callInput.text !== 'string' || !callInput.text.trim()) {
    return {
      available: false,
      reason: 'empty-input',
      ...(primaryIdentity.cacheModel ? { model: primaryIdentity.cacheModel } : {}),
      cached: false,
      key: primaryIdentity.key,
      constraints: { ...originalConstraints },
    }
  }

  const isStrictlyUsable = (entry: CachedSummary | undefined): entry is CachedSummary => {
    if (!entry || typeof entry.summary !== 'string' || !entry.summary.trim()) return false
    if (entry.withinCap === false) return false
    return satisfiesSummaryCaps(entry.summary, validationCaps)
  }

  const strictHitResult = (
    entry: CachedSummary,
    matchedKey: string,
    cacheModel: string | undefined,
  ): StrictSummary => {
    const normalizedSummary = entry.summary.trim().replace(/\s+/g, ' ')
    const matchedModel = normalizeModel(entry.model) ?? cacheModel
    const matchedPrompt = normalizePrompt(entry.prompt)
    return {
      available: true,
      summary: normalizedSummary,
      ...(matchedModel ? { model: matchedModel } : {}),
      ...(matchedPrompt ? { prompt: matchedPrompt } : {}),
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
      const { cacheModel, cacheProvider, cacheKeyInput, key } = buildIdentityFor(
        target,
        true,
        false,
      )
      if (!fallbackKey) {
        fallbackKey = key
        fallbackModel = cacheModel
      }
      if (!cacheModel || !cacheProvider) {
        const matched = findOfflineCachedEntry(
          cacheKeyInput,
          key,
          contentKey,
          options.cache,
          isStrictlyUsable,
        )
        if (matched) return strictHitResult(matched[1], matched[0], cacheModel)
        continue
      }
      const hit = options.cache.get(key)
      if (isStrictlyUsable(hit)) return strictHitResult(hit, key, cacheModel)
    }

    return {
      available: false,
      reason: options.offline ? 'offline-cache-miss' : 'provider-missing',
      ...(fallbackModel ? { model: fallbackModel } : {}),
      cached: false,
      key: fallbackKey,
      constraints: { ...originalConstraints },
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
      const hit = options.cache.get(primaryIdentity.key)
      if (isStrictlyUsable(hit)) {
        return strictHitResult(hit, primaryIdentity.key, primaryIdentity.cacheModel)
      }
    }
    return {
      available: false,
      reason: 'provider-missing',
      ...(primaryIdentity.cacheModel ? { model: primaryIdentity.cacheModel } : {}),
      cached: false,
      key: primaryIdentity.key,
      constraints: { ...originalConstraints },
    }
  }

  let totalAttempts: number | undefined
  let totalUsage: TokenUsage | undefined
  let lastFailure: StrictSummaryUnavailable | undefined
  let lastNonMissingFailure: StrictSummaryUnavailable | undefined

  for (const candidate of candidates) {
    throwIfAborted(callInput.signal)
    const { cacheModel, cacheProvider, key } = buildIdentityFor(candidate, false)
    const hit = options.cache.get(key)
    if (isStrictlyUsable(hit)) return strictHitResult(hit, key, cacheModel)

    const strictResult = await summarizeStrict(callInput, {
      summarizer: candidate,
      ...(options.prompt !== undefined ? { prompt: options.prompt } : {}),
    })
    throwIfAborted(callInput.signal)

    if (typeof strictResult.attempts === 'number' && Number.isFinite(strictResult.attempts)) {
      totalAttempts = (totalAttempts ?? 0) + strictResult.attempts
    }
    totalUsage = sumTokenUsage(totalUsage, strictResult.usage)

    if (strictResult.available) {
      const effectiveModel = normalizeModel(strictResult.model) ?? cacheModel
      const effectivePrompt = normalizePrompt(strictResult.prompt)
      options.cache.set(key, {
        summary: strictResult.summary,
        withinCap: true,
        ...(effectiveModel ? { model: effectiveModel } : {}),
        ...(cacheProvider ? { provider: cacheProvider } : {}),
        ...(effectivePrompt ? { prompt: effectivePrompt } : {}),
        contentKey,
      })
      return {
        ...strictResult,
        ...(effectiveModel ? { model: effectiveModel } : {}),
        ...(effectivePrompt ? { prompt: effectivePrompt } : {}),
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
