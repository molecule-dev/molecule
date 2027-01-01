/**
 * Local provenance-metadata normalization and public error sanitization helpers.
 *
 * Kept inside `@molecule/api-ai-summarization-llm` so this bond stays runtime-compatible
 * with `@molecule/api-ai-summarization@^1.6.0` peer installations while enforcing
 * identical placeholder-model rejection and safe public publication error rules.
 *
 * @module
 */

import type { SummaryUnavailableReason } from '@molecule/api-ai-summarization'

/** Placeholder model labels rejected when validating summary model provenance. */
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

const SAFE_MISSING_METADATA_ERROR_RE =
  /^Summary(?: for "[^"]+")? is missing required (?:model(?: \(received placeholder "(?:unknown|unknown model|unspecified|unidentified|none|null|undefined|n\/a|na|-)"\))?(?: and )?)?(?:prompt)? metadata$/

/**
 * Normalizes a summary model id, returning `undefined` for blank, non-string,
 * or placeholder values (`'unknown'`, `'unknown model'`, `'unspecified'`,
 * `'unidentified'`, `'none'`, `'null'`, `'undefined'`, `'n/a'`, `'na'`, `'-'`).
 *
 * @param value - Candidate model identifier.
 * @returns Trimmed non-placeholder model id, or `undefined`.
 */
export function normalizeValidSummaryModel(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  if (!trimmed) return undefined
  return PLACEHOLDER_MODEL_VALUES.has(trimmed.toLowerCase()) ? undefined : trimmed
}

/**
 * Maps an internal summary failure reason and optional raw error string to a
 * safe, generic message suitable for public publication outputs
 * (`PublishedSummaryUnavailable` and `summaries.json`). Never echoes raw
 * provider exceptions, upstream payloads, or credentials.
 *
 * @param reason - Machine-readable unavailability reason.
 * @param rawError - Optional internal error or validation detail.
 * @returns Safe public message, or `undefined` when no public message is needed.
 */
export function sanitizePublicSummaryError(
  reason: SummaryUnavailableReason,
  rawError?: string,
): string | undefined {
  const trimmed = typeof rawError === 'string' ? rawError.trim() : ''
  switch (reason) {
    case 'provider-error':
      return 'Summarization provider failed to generate a summary.'
    case 'provider-missing':
      return trimmed ? 'Summarization provider is not configured.' : undefined
    case 'cap-exceeded':
      return trimmed ? 'Summary exceeded configured length limits.' : undefined
    case 'missing-metadata':
      return trimmed && SAFE_MISSING_METADATA_ERROR_RE.test(trimmed)
        ? trimmed
        : 'Summary is missing required metadata.'
    case 'invalid-output':
      return trimmed || undefined
    case 'empty-input':
    case 'offline-cache-miss':
      return undefined
  }
}
