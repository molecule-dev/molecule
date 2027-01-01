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
  combineSummaryPolicyIds,
  composeSummaryValidators,
  evaluateSummaryValidator,
  resolveEffectiveConstraints,
  satisfiesSummaryCaps,
  type StrictSummary,
  type SummarizeInput,
  type SummaryUnavailableReason,
  type SummaryValidator,
} from '@molecule/api-ai-summarization'

import {
  type BatchSummaryItem,
  summarizeBatchStrict,
  type SummarizeBatchStrictOptions,
  summaryContentKey,
} from './cache.js'
import { normalizeValidSummaryModel, sanitizePublicSummaryError } from './metadata.js'
import { resolveSummarizerIdentity } from './provider-config.js'

const UNSAFE_OBJECT_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

/**
 * Machine-readable reason why a published summary entry is unavailable.
 */
export type PublishedSummaryUnavailableReason = SummaryUnavailableReason

/**
 * Policy controlling terminal handling when a configured summarization provider
 * fails or exhausts bounded retries with invalid/over-cap output (distinct from
 * intentional keyless/offline misses `'provider-missing'` / `'offline-cache-miss'`
 * or `'empty-input'`).
 *
 * - `'unavailable'` (default): record `{ available: false, reason, error? }`
 *   and return the batch result without throwing.
 * - `'throw'`: throw {@link PublishedSummaryProviderError} when any item fails
 *   due to a configured provider error, exhausted-retry cap/output rejection, or
 *   missing required metadata, while still allowing keyless/offline misses and
 *   empty inputs to resolve cleanly to `{ available: false }`.
 */
export type PublishedSummaryFailurePolicy = 'unavailable' | 'throw'

const CONFIGURED_PROVIDER_FAILURE_REASONS = new Set<PublishedSummaryUnavailableReason>([
  'provider-error',
  'cap-exceeded',
  'invalid-output',
  'missing-metadata',
])

/**
 * Returns `true` when `reason` indicates a configured provider broke, exhausted
 * retries without a compliant summary, or violated `requireMetadata: true`
 * (as opposed to keyless/offline cache misses `'provider-missing'` /
 * `'offline-cache-miss'` or `'empty-input'`).
 *
 * @param reason - Machine-readable unavailability reason on a published summary.
 * @returns `true` when `reason` is a configured-provider terminal failure.
 */
export function isProviderFailureReason(reason: PublishedSummaryUnavailableReason): boolean {
  return CONFIGURED_PROVIDER_FAILURE_REASONS.has(reason)
}

/**
 * Error thrown by {@link createPublishedSummaries} when `onProviderError: 'throw'`
 * or `onFailure: 'throw'` is configured and one or more items fail due to a
 * configured provider error, exhausted-retry invalid/over-cap output, or
 * missing required metadata.
 */
export class PublishedSummaryProviderError extends Error {
  /** Structured per-item failure details for every configured-provider failure in the batch. */
  readonly failures: readonly PublishedSummaryFailure[]

  /**
   * Creates a provider failure error holding deeply frozen failure records.
   *
   * @param failures - One or more configured-provider failure records.
   */
  constructor(failures: readonly PublishedSummaryFailure[]) {
    const frozen = Object.freeze(failures.map((f) => Object.freeze({ ...f })))
    const detail = frozen
      .map((f) => `${f.id} (${f.reason}${f.error ? `: ${f.error}` : ''})`)
      .join('; ')
    super(`Configured summarization provider failed for ${frozen.length} item(s): ${detail}`)
    this.name = 'PublishedSummaryProviderError'
    this.failures = frozen
  }
}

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
  /**
   * Safe reusable prompt text or prompt identifier that produced this summary,
   * when known. Newly generated summaries record `options.prompt`; warm and
   * keyless cache hits preserve the historical `prompt` stored with the cached
   * row. Use `input.focus` for active steering instructions that participate
   * in cache identity.
   */
  readonly prompt?: string
  /** Provider- and model-scoped cache key (`summaryKey(...)`), when known. */
  readonly cacheKey?: string
  /**
   * Optional generation method distinguishing LLM-generated abstractive
   * summaries (`'abstractive'`, default when omitted) from explicitly
   * requested extractive summaries (`'extractive'`).
   */
  readonly method?: 'abstractive' | 'extractive'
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
  /** Disallowed on unavailable records so generation method never leaks into output. */
  readonly method?: never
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

/** Options controlling metadata and validation enforcement when publishing strict summaries. */
export interface PublishedSummaryOptions {
  /**
   * When `true`, reject an available summary lacking a non-empty, non-placeholder
   * `model` or non-empty `prompt`, returning `{ available: false, reason: 'missing-metadata' }`
   * instead of publishing incomplete metadata or stamping `'unknown'`.
   * Defaults to `false`.
   */
  requireMetadata?: boolean
  /**
   * Optional caller-supplied summary validation predicate enforced on both
   * cached hits and fresh provider outputs so rejected text is never published
   * as `available: true`.
   */
  validateSummary?: SummaryValidator
  /**
   * Optional stable policy identifier hashed into `contentKey` and cache keys
   * so summaries produced under distinct policies remain isolated.
   */
  policyId?: string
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
   * Terminal failure policy or per-item failure observer:
   * - `'unavailable'` (default): return `{ available: false, reason, error? }`
   *   for unavailable items without throwing.
   * - `'throw'`: throw {@link PublishedSummaryProviderError} when any item fails
   *   due to a configured provider error, exhausted-retry cap/output rejection,
   *   or `missing-metadata`, while keeping keyless/offline misses
   *   (`'provider-missing'`, `'offline-cache-miss'`) and `'empty-input'` as
   *   explicit `{ available: false }` records.
   * - `(failure) => void`: callback invoked once for every item that resolves to
   *   `{ available: false }` (including `'missing-metadata'` when
   *   `requireMetadata: true`).
   */
  onFailure?: PublishedSummaryFailurePolicy | ((failure: PublishedSummaryFailure) => void)
  /**
   * Explicit policy or observer specifically for configured-provider terminal
   * failures (`'provider-error'`, `'cap-exceeded'`, `'invalid-output'`,
   * `'missing-metadata'`), excluding keyless/offline cache misses
   * (`'provider-missing'`, `'offline-cache-miss'`) and `'empty-input'`:
   * - `'unavailable'` (default): record `{ available: false }` and continue.
   * - `'throw'`: throw {@link PublishedSummaryProviderError} after the batch
   *   completes (so any succeeded siblings still persist when `saveCache: true`).
   * - `(failure) => void`: callback invoked only for configured-provider failures.
   */
  onProviderError?: PublishedSummaryFailurePolicy | ((failure: PublishedSummaryFailure) => void)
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

/** Normalizes optional summary generation method metadata. */
function normalizeMethod(value: unknown): 'abstractive' | 'extractive' | undefined {
  return value === 'abstractive' || value === 'extractive' ? value : undefined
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
  const effectivePolicyId = combineSummaryPolicyIds(options.policyId, item.input.policyId)
  const effectiveValidator = composeSummaryValidators(
    options.validateSummary,
    item.input.validateSummary,
  )
  const contentKey = summaryContentKey(
    effectivePolicyId !== undefined ? { ...item.input, policyId: effectivePolicyId } : item.input,
  )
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
    const error = sanitizePublicSummaryError(result.reason, normalizeOptionalString(result.error))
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
  const constraints = resolveEffectiveConstraints({
    ...item.input,
    ...(effectiveValidator ? { validateSummary: effectiveValidator } : {}),
  })
  if (!summary || !satisfiesSummaryCaps(summary, item.input)) {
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

  const customValidation = evaluateSummaryValidator(effectiveValidator, summary, {
    constraints,
    text: item.input.text,
    format: item.input.format,
    focus: item.input.focus,
    model: normalizeOptionalString(result.model),
    policyId: effectivePolicyId,
    source: result.cached ? 'cached' : 'fresh',
  })
  if (!customValidation.valid) {
    return Object.freeze({
      id,
      available: false as const,
      contentKey,
      cached: false as const,
      reason: 'invalid-output' as const,
      ...(customValidation.reason ? { error: customValidation.reason } : {}),
      ...(cacheKey !== undefined ? { cacheKey } : {}),
    })
  }

  const rawModel = normalizeOptionalString(result.model)
  const model = normalizeValidSummaryModel(result.model)
  const prompt = normalizeOptionalString(result.prompt)
  const method = normalizeMethod(result.method)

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
    ...(method !== undefined ? { method } : {}),
    ...(cacheKey !== undefined ? { cacheKey } : {}),
  })
}

/** Validates and resolves `onFailure` and `onProviderError` terminal failure policies and callbacks. */
function resolveTerminalFailureHandling(options: CreatePublishedSummariesOptions): {
  policy: PublishedSummaryFailurePolicy
  onFailureCallback?: (failure: PublishedSummaryFailure) => void
  onProviderErrorCallback?: (failure: PublishedSummaryFailure) => void
} {
  let onFailurePolicy: PublishedSummaryFailurePolicy | undefined
  let onFailureCallback: ((failure: PublishedSummaryFailure) => void) | undefined
  if (typeof options.onFailure === 'function') {
    onFailureCallback = options.onFailure
  } else if (options.onFailure !== undefined) {
    if (options.onFailure !== 'unavailable' && options.onFailure !== 'throw') {
      throw new RangeError(
        `Invalid createPublishedSummaries onFailure policy: ${JSON.stringify(options.onFailure)} (expected 'unavailable', 'throw', or a callback)`,
      )
    }
    onFailurePolicy = options.onFailure
  }

  let onProviderErrorPolicy: PublishedSummaryFailurePolicy | undefined
  let onProviderErrorCallback: ((failure: PublishedSummaryFailure) => void) | undefined
  if (typeof options.onProviderError === 'function') {
    onProviderErrorCallback = options.onProviderError
  } else if (options.onProviderError !== undefined) {
    if (options.onProviderError !== 'unavailable' && options.onProviderError !== 'throw') {
      throw new RangeError(
        `Invalid createPublishedSummaries onProviderError policy: ${JSON.stringify(options.onProviderError)} (expected 'unavailable', 'throw', or a callback)`,
      )
    }
    onProviderErrorPolicy = options.onProviderError
  }

  if (
    onFailurePolicy !== undefined &&
    onProviderErrorPolicy !== undefined &&
    onFailurePolicy !== onProviderErrorPolicy
  ) {
    throw new RangeError(
      `Conflicting createPublishedSummaries failure policies: onFailure="${onFailurePolicy}" disagrees with onProviderError="${onProviderErrorPolicy}"`,
    )
  }

  return {
    policy: onProviderErrorPolicy ?? onFailurePolicy ?? 'unavailable',
    onFailureCallback,
    onProviderErrorCallback,
  }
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
 * when `offline: true`). `input.focus` controls the active steering
 * instruction and participates in cache identity (changing `focus` causes a
 * cache miss), whereas `options.prompt` records provenance metadata for newly
 * generated summaries while cached hits retain their original `prompt` and
 * `model`. The LLM provider already enforces bounded cap retries
 * (`attempts` / `maxAttempts`), so callers should not wrap this function in a
 * nested retry loop. Accepted summaries have already passed strict cap
 * enforcement and should be published unchanged without a regex sentence
 * splitter, second local validator, or extractive prose-copying fallback.
 *
 * Pass `onProviderError: 'throw'` (or `onFailure: 'throw'`) when a configured
 * provider breaking or exhausting retries with invalid/over-cap output must
 * fail the build loudly with {@link PublishedSummaryProviderError}, while still
 * allowing keyless/offline misses (`'provider-missing'`, `'offline-cache-miss'`)
 * to resolve cleanly to `{ available: false }`.
 *
 * @param items - Ordered list of `{ id, input }` entries to summarize.
 * @param options - Cache, concurrency, providers (including `[]`), defaults, metadata check, and failure policy/callbacks.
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
  const { policy, onFailureCallback, onProviderErrorCallback } =
    resolveTerminalFailureHandling(options)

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
    ...(options.requireMetadata !== undefined ? { requireMetadata: options.requireMetadata } : {}),
    ...(options.concurrency !== undefined ? { concurrency: options.concurrency } : {}),
    ...(options.defaults !== undefined ? { defaults: options.defaults } : {}),
    ...(options.signal !== undefined ? { signal: options.signal } : {}),
    ...(options.saveCache !== undefined ? { saveCache: options.saveCache } : {}),
    ...(options.validateSummary !== undefined ? { validateSummary: options.validateSummary } : {}),
    ...(options.policyId !== undefined ? { policyId: options.policyId } : {}),
  }

  const rawById = await summarizeBatchStrict(items, batchOptions)

  const publishedItems: PublishedSummary[] = []
  const byId: Record<string, PublishedSummary> = {}
  const providerFailures: PublishedSummaryFailure[] = []
  let available = 0
  let unavailable = 0
  let cached = 0

  const explicitProviders = [
    ...(options.summarizer ? [options.summarizer] : []),
    ...(options.summarizers ?? []),
  ]
  const providerPolicyIds = new Set(
    explicitProviders
      .map((p) => resolveSummarizerIdentity(p).policyId)
      .filter((id): id is string => typeof id === 'string' && id.length > 0),
  )
  const sharedProviderPolicyId =
    explicitProviders.length > 0 &&
    providerPolicyIds.size === 1 &&
    explicitProviders.every((p) => resolveSummarizerIdentity(p).policyId !== undefined)
      ? [...providerPolicyIds][0]
      : undefined
  const recordPolicyId = combineSummaryPolicyIds(sharedProviderPolicyId, options.policyId)

  for (const entry of effectiveItems) {
    const strictResult = rawById[entry.id]!
    const record = toPublishedSummaryRecord(entry, strictResult, {
      requireMetadata: options.requireMetadata,
      ...(options.validateSummary !== undefined
        ? { validateSummary: options.validateSummary }
        : {}),
      ...(recordPolicyId !== undefined ? { policyId: recordPolicyId } : {}),
    })
    publishedItems.push(record)
    byId[entry.id] = record
    if (record.available) {
      available += 1
      if (record.cached) cached += 1
    } else {
      unavailable += 1
      const diagnosticError =
        (!strictResult.available ? normalizeOptionalString(strictResult.error) : undefined) ??
        record.error
      const failure: PublishedSummaryFailure = Object.freeze({
        id: record.id,
        contentKey: record.contentKey,
        reason: record.reason,
        ...(diagnosticError !== undefined ? { error: diagnosticError } : {}),
        ...(record.cacheKey !== undefined ? { cacheKey: record.cacheKey } : {}),
      })
      if (onFailureCallback) {
        onFailureCallback(failure)
      }
      if (isProviderFailureReason(record.reason)) {
        providerFailures.push(failure)
        if (onProviderErrorCallback) {
          onProviderErrorCallback(failure)
        }
      }
    }
  }

  if (policy === 'throw' && providerFailures.length > 0) {
    throw new PublishedSummaryProviderError(providerFailures)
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
