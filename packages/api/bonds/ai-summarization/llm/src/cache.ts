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
  type AISummarizationProvider,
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
  const model = normalizeModel(input.model)
  const provider = normalizeProvider(input.provider)
  const normalizedInput: SummarizeInput = {
    ...input,
    ...(model !== undefined ? { model } : { model: undefined }),
    ...(provider !== undefined ? { provider } : { provider: undefined }),
  }
  const key = summaryKey(normalizedInput)
  const contentKey = summaryContentKey(normalizedInput)
  const originalConstraints = Object.freeze({ ...resolveEffectiveConstraints(normalizedInput) })
  const validationCaps = Object.freeze({
    maxWords: originalConstraints.maxWords,
    maxCharacters: originalConstraints.maxCharacters,
    sentences: originalConstraints.sentences,
    format: normalizedInput.format,
  })
  const isUsable = (entry: CachedSummary | undefined): entry is CachedSummary => {
    if (!entry || !entry.summary) return false
    if (!options.strictCap) return true
    if (entry.withinCap === false) return false
    return satisfiesSummaryCaps(entry.summary, validationCaps)
  }

  if (options.offline) {
    // When running offline without an explicit model, resolve ambiguity across
    // ALL matching entries BEFORE returning any default-key hit.
    if (!model) {
      const matched = findOfflineCachedEntry(
        normalizedInput,
        key,
        contentKey,
        options.cache,
        isUsable,
      )
      if (matched) {
        const [matchedKey, entry] = matched
        return {
          summary: entry.summary,
          withinCap: options.strictCap ? true : entry.withinCap,
          constraints: { ...originalConstraints },
          ...(entry.model ? { model: entry.model } : {}),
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
      return {
        summary: hit.summary,
        withinCap: options.strictCap ? true : hit.withinCap,
        constraints: { ...originalConstraints },
        ...(hit.model ? { model: hit.model } : {}),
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
    return {
      summary: hit.summary,
      withinCap: options.strictCap ? true : hit.withinCap,
      constraints: { ...originalConstraints },
      ...(hit.model ? { model: hit.model } : {}),
      cached: true,
      key,
    }
  }

  const onCapFailure = normalizedInput.onCapFailure ?? (options.strictCap ? 'empty' : undefined)
  const summarizeInput: SummarizeInput = {
    ...normalizedInput,
    ...(onCapFailure ? { onCapFailure } : {}),
  }
  const result = await (options.summarizer ?? requireProvider()).summarize(summarizeInput)
  const effectiveModel = normalizeModel(result.model) ?? model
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
      ...(provider ? { provider } : {}),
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
  normalizedInput: SummarizeInput,
  defaultKey: string,
  contentKey: string,
  cache: SummaryCache,
  isUsable: (entry: CachedSummary | undefined) => entry is CachedSummary,
): [string, CachedSummary] | undefined {
  const requestedProvider = normalizeProvider(normalizedInput.provider)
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
          entryModel !== undefined &&
          summaryKey({ ...normalizedInput, model: entryModel, provider: requestedProvider }) ===
            entryKey)
      if (!providerMatches) continue
    }
    const matchesContent =
      entryKey === defaultKey ||
      entry.contentKey === contentKey ||
      ((entryModel !== undefined || entryProvider !== undefined) &&
        summaryKey({
          ...normalizedInput,
          model: entryModel,
          provider: requestedProvider ?? entryProvider,
        }) === entryKey)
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
  const model = normalizeModel(input.model)
  const provider = normalizeProvider(input.provider)
  const normalizedInput: SummarizeInput = {
    ...input,
    ...(model !== undefined ? { model } : { model: undefined }),
    ...(provider !== undefined ? { provider } : { provider: undefined }),
  }
  const key = summaryKey(normalizedInput)
  const contentKey = summaryContentKey(normalizedInput)
  const originalConstraints = Object.freeze({ ...resolveEffectiveConstraints(normalizedInput) })
  const validationCaps = Object.freeze({
    maxWords: originalConstraints.maxWords,
    maxCharacters: originalConstraints.maxCharacters,
    sentences: originalConstraints.sentences,
    format: normalizedInput.format,
  })

  if (typeof normalizedInput.text !== 'string' || !normalizedInput.text.trim()) {
    return {
      available: false,
      reason: 'empty-input',
      ...(model ? { model } : {}),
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
    if (!model) {
      const matched = findOfflineCachedEntry(
        normalizedInput,
        key,
        contentKey,
        options.cache,
        isStrictlyUsable,
      )
      if (matched) {
        const [matchedKey, entry] = matched
        const normalizedSummary = entry.summary.trim().replace(/\s+/g, ' ')
        const matchedModel = normalizeModel(entry.model)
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
        cached: false,
        key,
        constraints: { ...originalConstraints },
      }
    }

    const hit = options.cache.get(key)
    if (isStrictlyUsable(hit)) {
      const normalizedSummary = hit.summary.trim().replace(/\s+/g, ' ')
      const hitModel = normalizeModel(hit.model) ?? model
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
      model,
      cached: false,
      key,
      constraints: { ...originalConstraints },
    }
  }

  const hit = options.cache.get(key)
  if (isStrictlyUsable(hit)) {
    const normalizedSummary = hit.summary.trim().replace(/\s+/g, ' ')
    const hitModel = normalizeModel(hit.model) ?? model
    return {
      available: true,
      summary: normalizedSummary,
      ...(hitModel ? { model: hitModel } : {}),
      cached: true,
      key,
      constraints: { ...originalConstraints },
    }
  }

  const strictResult = await summarizeStrict(normalizedInput, {
    summarizer: options.summarizer,
  })
  if (!strictResult.available) {
    return {
      ...strictResult,
      cached: false,
      key,
    }
  }

  const effectiveModel = normalizeModel(strictResult.model) ?? model
  options.cache.set(key, {
    summary: strictResult.summary,
    withinCap: true,
    ...(effectiveModel ? { model: effectiveModel } : {}),
    ...(provider ? { provider } : {}),
    contentKey,
  })
  return {
    ...strictResult,
    ...(effectiveModel ? { model: effectiveModel } : {}),
    cached: false,
    key,
  }
}
