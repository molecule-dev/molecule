/**
 * Typed publication boundary over strict cached summarization results.
 *
 * Converts {@link StrictSummary} results from {@link summarizeCachedStrict} and
 * {@link summarizeBatchStrict} into immutable, discriminated
 * {@link PublishedSummary} records (`available: true` vs `available: false`) so
 * callers publish accepted summaries directly without writing a second local
 * validator or prose-copying fallback, and half-populated or mismatched-model
 * rows are unrepresentable at compile time.
 *
 * @module
 */

import {
  classifySummaryFailure,
  resolveEffectiveConstraints,
  satisfiesSummaryCaps,
  type StrictSummary,
  type SummarizeInput,
  type SummaryUnavailableReason,
} from '@molecule/api-ai-summarization'

import {
  type BatchSummaryItem,
  summarizeBatchStrict,
  type SummarizeBatchStrictOptions,
  summaryContentKey,
} from './cache.js'

const UNSAFE_OBJECT_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

const PLACEHOLDER_MODEL_VALUES = new Set([
  'unknown',
  'unknown model',
  'unspecified',
  'unidentified',
  'none',
  'null',
  'undefined',
  'n/a',
  'na',
  '-',
])

/**
 * Machine-readable reason why a published summary entry is unavailable.
 *
 * Extends {@link SummaryUnavailableReason} with `'missing-metadata'` when
 * `requireMetadata: true` rejects an available summary lacking a valid `model`
 * or `prompt`.
 */
export type PublishedSummaryUnavailableReason = SummaryUnavailableReason | 'missing-metadata'

/**
 * A validated, directly publishable summary record.
 *
 * Every available record has already passed strict cap validation
 * (`satisfiesSummaryCaps`), so callers can publish `summary` directly without
 * adding a second local validator or extractive fallback.
 */
export interface PublishedSummaryAvailable {
  /** Logical caller identifier for this item (for example a section or record id). */
  readonly id: string
  readonly available: true
  /** Accepted summary text validated against all active word, character, and sentence caps. */
  readonly summary: string
  /**
   * Model- and provider-agnostic SHA-256 content identity (`summaryContentKey(input)`),
   * distinct from logical `id` and provider-scoped `cacheKey`.
   */
  readonly contentKey: string
  /** `true` when served from a validated cache hit; `false` when generated in this run. */
  readonly cached: boolean
  /** Actual responding model id reported by the provider or stored in cache, when known. */
  readonly model?: string
  /** Safe reusable prompt text or prompt identifier behind this summary, when known. */
  readonly prompt?: string
  /** Provider- and model-scoped cache key (`summaryKey(...)`), when known. */
  readonly cacheKey?: string
  /** Disallowed on available records so mixed available/unavailable states fail type-checking. */
  readonly reason?: never
  /** Disallowed on available records so mixed available/unavailable states fail type-checking. */
  readonly error?: never
}

/**
 * An explicit unavailable published summary record.
 *
 * Guarantees at compile time that `summary`, `model`, and `prompt` cannot be
 * attached to an unavailable entry, preventing half-populated rows, leaked
 * failed-provider model names, or extractive fallback copy.
 */
export interface PublishedSummaryUnavailable {
  /** Logical caller identifier for this item (for example a section or record id). */
  readonly id: string
  readonly available: false
  /** Model- and provider-agnostic SHA-256 content identity (`summaryContentKey(input)`). */
  readonly contentKey: string
  readonly cached: false
  /** Machine-readable reason why no publishable summary was produced. */
  readonly reason: PublishedSummaryUnavailableReason
  /** Error detail when a provider failed or metadata validation rejected the entry. */
  readonly error?: string
  /** Provider- and model-scoped cache key attempted, when known. */
  readonly cacheKey?: string
  /** Disallowed on unavailable records so half-populated states fail type-checking. */
  readonly summary?: never
  /** Disallowed on unavailable records so failed-provider models never leak into output. */
  readonly model?: never
  /** Disallowed on unavailable records so rejected prompts never leak into output. */
  readonly prompt?: never
}

/**
 * Strict-metadata variant of {@link PublishedSummaryAvailable} returned when
 * `requireMetadata: true`, guaranteeing non-empty `model` and `prompt` at
 * compile time.
 */
export interface StrictMetadataPublishedSummaryAvailable extends PublishedSummaryAvailable {
  /** Actual responding model id, guaranteed non-empty and non-placeholder. */
  readonly model: string
  /** Safe reusable prompt or prompt identifier, guaranteed non-empty. */
  readonly prompt: string
}

/**
 * Discriminated publication record returned when `requireMetadata: true`.
 */
export type StrictMetadataPublishedSummary =
  StrictMetadataPublishedSummaryAvailable | PublishedSummaryUnavailable

/**
 * Discriminated publication record for one summarized item.
 *
 * Narrow on `entry.available`: `true` provides the accepted `summary`, actual
 * responding `model`, `prompt`, and `contentKey`; `false` provides `contentKey`,
 * explicit `reason`, and optional `error` with zero `summary`, `model`, or
 * `prompt` fields.
 */
export type PublishedSummary = PublishedSummaryAvailable | PublishedSummaryUnavailable

/** Options controlling metadata enforcement when publishing strict summaries. */
export interface PublishedSummaryOptions {
  /**
   * When `true`, reject an available summary lacking a non-empty, non-placeholder
   * `model` or non-empty `prompt`, returning `{ available: false, reason: 'missing-metadata' }`
   * instead of publishing incomplete metadata or stamping `'unknown'`.
   * Defaults to `false`.
   */
  requireMetadata?: boolean
}

/** Failure details reported for an unavailable item in {@link createPublishedSummaries}. */
export interface PublishedSummaryFailure {
  /** Logical identifier of the item that did not produce a publishable summary. */
  readonly id: string
  /** Model- and provider-agnostic content identity (`summaryContentKey(effectiveInput)`). */
  readonly contentKey: string
  /** Machine-readable reason why no publishable summary was produced. */
  readonly reason: PublishedSummaryUnavailableReason
  /** Error detail when a provider failed or required metadata was missing. */
  readonly error?: string
  /** Provider- and model-scoped cache key attempted, when known. */
  readonly cacheKey?: string
}

/** Aggregate counts for a {@link PublishedSummariesResult}. */
export interface PublishedSummariesStats {
  /** Total items processed. */
  readonly total: number
  /** Items that resolved to `available: true`. */
  readonly available: number
  /** Items that resolved to `available: false`. */
  readonly unavailable: number
  /** Available items served from cache (`cached: true`). */
  readonly cached: number
}

/** Options for {@link createPublishedSummaries}. */
export interface CreatePublishedSummariesOptions
  extends Omit<SummarizeBatchStrictOptions, 'onFailure'>, PublishedSummaryOptions {
  /**
   * Optional callback invoked once for every item that resolves to
   * `{ available: false }` (including `'missing-metadata'` when
   * `requireMetadata: true`).
   */
  onFailure?: (failure: PublishedSummaryFailure) => void
}

/** Immutable publication bundle returned by {@link createPublishedSummaries}. */
export interface PublishedSummariesResult<TEntry extends PublishedSummary = PublishedSummary> {
  /** Ordered publication records in caller input order. */
  readonly items: readonly TEntry[]
  /** Lookup map of `id -> PublishedSummary` in caller input order. */
  readonly byId: Readonly<Record<string, TEntry>>
  /** Aggregate availability and cache hit counts. */
  readonly stats: Readonly<PublishedSummariesStats>
}

/** Immutable publication bundle returned when `requireMetadata: true`. */
export type StrictMetadataPublishedSummariesResult =
  PublishedSummariesResult<StrictMetadataPublishedSummary>

/** Trims an optional string value, collapsing blank or non-string values to `undefined`. */
function normalizeOptionalString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

/** Normalizes a model identifier, rejecting blank and placeholder values such as `'unknown'`. */
function normalizeValidModel(value: unknown): string | undefined {
  const trimmed = normalizeOptionalString(value)
  if (!trimmed) return undefined
  return PLACEHOLDER_MODEL_VALUES.has(trimmed.toLowerCase()) ? undefined : trimmed
}

/** Validates and trims a logical item identifier. */
function normalizeItemId(rawId: unknown): string {
  const id = typeof rawId === 'string' ? rawId.trim() : ''
  if (!id || UNSAFE_OBJECT_KEYS.has(id)) {
    throw new Error(`Invalid published summary item id: ${JSON.stringify(rawId)}`)
  }
  return id
}

/**
 * Converts one {@link BatchSummaryItem} and its {@link StrictSummary} result into
 * a frozen, discriminated {@link PublishedSummary} record.
 *
 * Preserves accepted summary text, actual responding `model`, `prompt`, and
 * model-agnostic `contentKey` (`summaryContentKey(item.input)`) on the
 * `available: true` branch, and omits `summary`, `model`, and `prompt` on the
 * `available: false` branch so failed providers or rejected attempts never leak
 * half-populated rows or fallback prose.
 *
 * @param item - Logical item id and effective summarize input used for `result`.
 * @param result - Strict summary returned by `summarizeCachedStrict`, `summarizeBatchStrict`, or `summarizeStrict`.
 * @param options - Optional publication checks (such as `requireMetadata`).
 * @returns Deeply frozen {@link PublishedSummary}.
 */
export function toPublishedSummaryRecord(
  item: BatchSummaryItem,
  result: StrictSummary,
  options: { requireMetadata: true },
): StrictMetadataPublishedSummary
export function toPublishedSummaryRecord(
  item: BatchSummaryItem,
  result: StrictSummary,
  options?: PublishedSummaryOptions,
): PublishedSummary
export function toPublishedSummaryRecord(
  item: BatchSummaryItem,
  result: StrictSummary,
  options: PublishedSummaryOptions = {},
): PublishedSummary {
  const id = normalizeItemId(item.id)
  const contentKey = summaryContentKey(item.input)
  const cacheKey = normalizeOptionalString(result.key)

  if (typeof item.input.text !== 'string' || !item.input.text.trim()) {
    return Object.freeze({
      id,
      available: false as const,
      contentKey,
      cached: false as const,
      reason: 'empty-input' as const,
      ...(cacheKey !== undefined ? { cacheKey } : {}),
    })
  }

  if (!result.available) {
    const error = normalizeOptionalString(result.error)
    return Object.freeze({
      id,
      available: false as const,
      contentKey,
      cached: false as const,
      reason: result.reason,
      ...(error !== undefined ? { error } : {}),
      ...(cacheKey !== undefined ? { cacheKey } : {}),
    })
  }

  const summary =
    typeof result.summary === 'string' ? result.summary.trim().replace(/\s+/g, ' ') : ''
  if (!summary || !satisfiesSummaryCaps(summary, item.input)) {
    const constraints = resolveEffectiveConstraints(item.input)
    const reason = classifySummaryFailure(summary, true, constraints)
    return Object.freeze({
      id,
      available: false as const,
      contentKey,
      cached: false as const,
      reason,
      ...(cacheKey !== undefined ? { cacheKey } : {}),
    })
  }

  const rawModel = normalizeOptionalString(result.model)
  const model = normalizeValidModel(result.model)
  const prompt = normalizeOptionalString(result.prompt)

  if (options.requireMetadata) {
    const missing: string[] = []
    if (!model) {
      missing.push(rawModel ? `model (received placeholder "${rawModel}")` : 'model')
    }
    if (!prompt) {
      missing.push('prompt')
    }
    if (missing.length > 0) {
      return Object.freeze({
        id,
        available: false as const,
        contentKey,
        cached: false as const,
        reason: 'missing-metadata' as const,
        error: `Summary for "${id}" is missing required ${missing.join(' and ')} metadata`,
        ...(cacheKey !== undefined ? { cacheKey } : {}),
      })
    }
  }

  return Object.freeze({
    id,
    available: true as const,
    summary,
    contentKey,
    cached: Boolean(result.cached),
    ...(model !== undefined ? { model } : {}),
    ...(prompt !== undefined ? { prompt } : {}),
    ...(cacheKey !== undefined ? { cacheKey } : {}),
  })
}

/**
 * Summarizes an ordered batch of items via {@link summarizeBatchStrict} and
 * returns immutable, discriminated {@link PublishedSummary} records ready for
 * static or API publication.
 *
 * Pass `summarizers` directly even when no API key is configured
 * (`summarizers: []`) instead of short-circuiting before opening the cache:
 * verified cache hits are reused offline with their stored `model`, `prompt`,
 * and `contentKey`, while only uncached or conflicting items resolve to
 * `{ available: false, reason: 'provider-missing' }` (or `'offline-cache-miss'`
 * when `offline: true`). Accepted summaries have already passed strict cap
 * enforcement and should be published directly without a second local validator
 * or extractive prose-copying fallback.
 *
 * @param items - Ordered list of `{ id, input }` entries to summarize.
 * @param options - Cache, concurrency, providers (including `[]`), defaults, metadata check, and failure callback.
 * @returns Frozen {@link PublishedSummariesResult} containing ordered `items`, `byId`, and `stats`.
 */
export function createPublishedSummaries(
  items: readonly BatchSummaryItem[],
  options: CreatePublishedSummariesOptions & { requireMetadata: true },
): Promise<StrictMetadataPublishedSummariesResult>
export function createPublishedSummaries(
  items: readonly BatchSummaryItem[],
  options: CreatePublishedSummariesOptions,
): Promise<PublishedSummariesResult>
export async function createPublishedSummaries(
  items: readonly BatchSummaryItem[],
  options: CreatePublishedSummariesOptions,
): Promise<PublishedSummariesResult> {
  const seenIds = new Set<string>()
  const effectiveItems: Array<{ id: string; input: SummarizeInput }> = []
  for (const item of items) {
    const id = normalizeItemId(item.id)
    if (seenIds.has(id)) {
      throw new Error(`Duplicate published summary item id "${id}"`)
    }
    seenIds.add(id)
    const effectiveInput: SummarizeInput = {
      ...(options.defaults ?? {}),
      ...item.input,
    }
    effectiveItems.push({ id, input: effectiveInput })
  }

  const batchOptions: SummarizeBatchStrictOptions = {
    cache: options.cache,
    ...(options.summarizer !== undefined ? { summarizer: options.summarizer } : {}),
    ...(options.summarizers !== undefined ? { summarizers: options.summarizers } : {}),
    ...(options.prompt !== undefined ? { prompt: options.prompt } : {}),
    ...(options.offline !== undefined ? { offline: options.offline } : {}),
    ...(options.concurrency !== undefined ? { concurrency: options.concurrency } : {}),
    ...(options.defaults !== undefined ? { defaults: options.defaults } : {}),
    ...(options.signal !== undefined ? { signal: options.signal } : {}),
    ...(options.saveCache !== undefined ? { saveCache: options.saveCache } : {}),
  }

  const rawById = await summarizeBatchStrict(items, batchOptions)

  const publishedItems: PublishedSummary[] = []
  const byId: Record<string, PublishedSummary> = {}
  let available = 0
  let unavailable = 0
  let cached = 0

  for (const entry of effectiveItems) {
    const strictResult = rawById[entry.id]!
    const record = toPublishedSummaryRecord(entry, strictResult, {
      requireMetadata: options.requireMetadata,
    })
    publishedItems.push(record)
    byId[entry.id] = record
    if (record.available) {
      available += 1
      if (record.cached) cached += 1
    } else {
      unavailable += 1
      if (options.onFailure) {
        options.onFailure({
          id: record.id,
          contentKey: record.contentKey,
          reason: record.reason,
          ...(record.error !== undefined ? { error: record.error } : {}),
          ...(record.cacheKey !== undefined ? { cacheKey: record.cacheKey } : {}),
        })
      }
    }
  }

  return Object.freeze({
    items: Object.freeze(publishedItems),
    byId: Object.freeze(byId),
    stats: Object.freeze({
      total: publishedItems.length,
      available,
      unavailable,
      cached,
    }),
  })
}
