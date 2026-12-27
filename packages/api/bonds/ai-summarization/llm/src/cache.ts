/**
 * A summary cache kept in one JSON file, keyed by a hash of the text and the
 * caps — so an unchanged text is never summarized twice, across builds.
 *
 * Works with any bonded `ai-summarization` provider.
 *
 * @module
 */

import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

import type {
  AISummarizationProvider,
  SummarizeInput,
  SummarizeResult,
} from '@molecule/api-ai-summarization'
import { requireProvider } from '@molecule/api-ai-summarization'

import { firstSentences, meetsCap } from './provider.js'

/**
 * Checks whether a summary satisfies the requested word and sentence caps.
 *
 * @param summary - Candidate summary text.
 * @param input - Cap-relevant fields from the summarization request.
 * @returns `true` when the summary satisfies every requested cap.
 */
function satisfiesSummaryCaps(
  summary: string,
  input: Pick<SummarizeInput, 'maxWords' | 'sentences' | 'format'>,
): boolean {
  const trimmed = summary.trim().replace(/\s+/g, ' ')
  if (!trimmed) return false
  const sentences = input.sentences ?? (input.format === 'tldr' ? 1 : undefined)
  if (!input.maxWords && !sentences) return true
  if (!meetsCap(trimmed, input.maxWords)) return false
  if (sentences) {
    const kept = firstSentences(trimmed, sentences)
    if (!kept || kept !== trimmed) return false
  }
  return true
}

/** One cached summary. */
export interface CachedSummary {
  summary: string
  withinCap?: boolean
  /** The model id that produced this summary, from the provider response or request. */
  model?: string
  /**
   * Model-agnostic content key (`summaryContentKey(input)`) so offline/keyless
   * builds can reuse a validated cached summary without knowing which model
   * originally generated it.
   */
  contentKey?: string
}

/** The cache: a key → summary map persisted to a JSON file. */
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
 * The model-agnostic content key for a request: a SHA-256 of the normalized
 * text and every shape/cap option except `model`. Used for offline/keyless
 * cache lookup when no provider/model is configured.
 *
 * @param input - The summarize request.
 * @returns A 64-char hex key.
 */
export function summaryContentKey(input: SummarizeInput): string {
  const basis = JSON.stringify([
    input.text.replace(/\s+/g, ' ').trim(),
    input.maxWords ?? null,
    input.sentences ?? null,
    input.maxLength ?? null,
    input.format ?? null,
    input.focus ?? null,
  ])
  return createHash('sha256').update(basis).digest('hex')
}

/**
 * The cache key for a request: a SHA-256 of the text (whitespace-normalized)
 * and every option that changes the answer, including `model` when supplied.
 *
 * @param input - The summarize request.
 * @returns A 64-char hex key.
 */
export function summaryKey(input: SummarizeInput): string {
  const basis = JSON.stringify([
    input.text.replace(/\s+/g, ' ').trim(),
    input.maxWords ?? null,
    input.sentences ?? null,
    input.maxLength ?? null,
    input.format ?? null,
    input.focus ?? null,
    normalizeModel(input.model) ?? null,
  ])
  return createHash('sha256').update(basis).digest('hex')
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
 * return `{ summary: '', withinCap: false, cached: false, key }` instead of
 * calling a provider.
 *
 * Pass `strictCap: true` when an over-cap or unusable result must never be
 * published or crash a build: `onCapFailure` defaults to `'empty'` (unless
 * overridden on `input`), and if `withinCap === false` after retries, `summary`
 * is cleared to `''` so callers treat it as unavailable rather than publishing
 * an over-cap or truncated sentence.
 *
 * @param input - The summarize request.
 * @param options - The cache, optional provider override, offline flag, and strictCap flag.
 * @param options.cache - The cache to read and fill.
 * @param options.summarizer - A provider to use instead of the bonded one.
 * @param options.offline - Return cache hits only; never call a provider on miss.
 * @param options.strictCap - Clear `summary` to `''` when `withinCap === false` and default `onCapFailure` to `'empty'`.
 * @returns The result, with `cached: true` on a hit, `model` when known, and `key` for publishing.
 */
export async function summarizeCached(
  input: SummarizeInput,
  options: {
    cache: SummaryCache
    summarizer?: AISummarizationProvider
    offline?: boolean
    strictCap?: boolean
  },
): Promise<SummarizeResult & { cached: boolean; key: string; model?: string }> {
  const model = normalizeModel(input.model)
  const normalizedInput = model === input.model ? input : { ...input, model }
  const key = summaryKey(normalizedInput)
  const contentKey = summaryContentKey(normalizedInput)
  const isUsable = (entry: CachedSummary | undefined): entry is CachedSummary => {
    if (!entry || !entry.summary) return false
    if (!options.strictCap) return true
    if (entry.withinCap === false) return false
    return satisfiesSummaryCaps(entry.summary, normalizedInput)
  }

  const hit = options.cache.get(key)
  if (isUsable(hit)) {
    return {
      summary: hit.summary,
      withinCap: options.strictCap ? true : hit.withinCap,
      ...(hit.model ? { model: hit.model } : {}),
      cached: true,
      key,
    }
  }
  if (options.offline) {
    // When running offline without a configured model (e.g. no API key in CI),
    // look up a unique validated cached entry for the same content/options.
    // Supports both entries with stored `contentKey` and legacy v1 entries
    // whose key was computed with `entry.model`.
    if (!model) {
      const matches: Array<[string, CachedSummary]> = []
      for (const [entryKey, entry] of Object.entries(options.cache.entries())) {
        if (!isUsable(entry)) continue
        const matchesContent =
          entry.contentKey === contentKey ||
          (entry.model !== undefined &&
            summaryKey({ ...normalizedInput, model: entry.model }) === entryKey)
        if (matchesContent) {
          matches.push([entryKey, entry])
        }
      }
      if (matches.length === 1) {
        const [matchedKey, matched] = matches[0]!
        return {
          summary: matched.summary,
          withinCap: matched.withinCap,
          ...(matched.model ? { model: matched.model } : {}),
          cached: true,
          key: matchedKey,
        }
      }
      // If multiple entries exist with identical summary text, reuse safely;
      // reject genuinely conflicting multi-model entries as ambiguous.
      if (matches.length > 1) {
        const distinctSummaries = new Set(matches.map(([, m]) => m.summary))
        if (distinctSummaries.size === 1) {
          const [matchedKey, matched] = matches[0]!
          return {
            summary: matched.summary,
            withinCap: matched.withinCap,
            ...(matched.model ? { model: matched.model } : {}),
            cached: true,
            key: matchedKey,
          }
        }
      }
    }
    return { summary: '', withinCap: false, cached: false, key }
  }
  const onCapFailure = normalizedInput.onCapFailure ?? (options.strictCap ? 'empty' : undefined)
  const summarizeInput =
    onCapFailure && onCapFailure !== normalizedInput.onCapFailure
      ? { ...normalizedInput, onCapFailure }
      : normalizedInput
  const result = await (options.summarizer ?? requireProvider()).summarize(summarizeInput)
  const effectiveModel = normalizeModel(result.model) ?? model
  const strictValid = !options.strictCap || satisfiesSummaryCaps(result.summary, normalizedInput)
  const effectiveWithinCap = options.strictCap
    ? result.withinCap !== false && strictValid
    : result.withinCap
  if (effectiveWithinCap !== false && result.summary) {
    options.cache.set(key, {
      summary: result.summary,
      withinCap: effectiveWithinCap,
      ...(effectiveModel ? { model: effectiveModel } : {}),
      contentKey,
    })
  } else if (options.strictCap) {
    return {
      ...result,
      summary: '',
      withinCap: false,
      ...(effectiveModel ? { model: effectiveModel } : {}),
      cached: false,
      key,
    }
  }
  return {
    ...result,
    withinCap: effectiveWithinCap,
    ...(effectiveModel ? { model: effectiveModel } : {}),
    cached: false,
    key,
  }
}
