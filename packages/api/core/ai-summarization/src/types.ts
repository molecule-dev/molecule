/**
 * AI summarization contract.
 *
 * Model-agnostic interface for turning a block of text into a concise summary.
 * The default provider (see `@molecule/api-ai-summarization-llm`) composes the
 * swappable `ai` chat bond (`@molecule/api-ai`): there is no separate
 * summarization vendor, only prompt orchestration over whatever LLM the app has
 * bonded. Apps may swap in their own `AISummarizationProvider` via
 * `bond('ai-summarization', provider)`.
 *
 * @module
 */

import type { TokenUsage } from '@molecule/api-ai'

/**
 * Effective constraints applied to a summarize request.
 */
export interface SummarizeConstraints {
  /** Soft target length in words hinted to the model, if supplied. */
  maxLength?: number
  /** Hard cap in words enforced in code, if supplied. */
  maxWords?: number
  /** Hard cap in characters (trimmed Unicode code points) enforced in code, if supplied. */
  maxCharacters?: number
  /** Hard sentence ceiling (`1..sentences` complete sentences) enforced in code, if active. */
  sentences?: number
  /** Maximum model calls allowed to satisfy active hard caps. */
  maxAttempts?: number
}

/**
 * Structured outcome returned by a {@link SummaryValidator}.
 *
 * Returning `true` or `{ valid: true }` accepts the summary; returning `false`,
 * a rejection reason string, or `{ valid: false, reason? }` rejects it so
 * bounded retries can ask again and strict/cached publication never accepts or
 * caches the rejected text.
 */
export type SummaryValidationResult =
  boolean | string | { readonly valid: true } | { readonly valid: false; readonly reason?: string }

/**
 * Context passed to a {@link SummaryValidator}.
 */
export interface SummaryValidationContext {
  /** Normalized effective hard and soft constraints for the request. */
  readonly constraints: SummarizeConstraints
  /** Source text being summarized. */
  readonly text: string
  /** Requested summary format, when set. */
  readonly format?: SummarizeInput['format']
  /** Active steering instruction, when set. */
  readonly focus?: string
  /** Responding or cached model id, when known. */
  readonly model?: string
  /** Stable policy identifier, when configured. */
  readonly policyId?: string
  /** Whether the candidate came from a fresh provider call or an existing cache row. */
  readonly source?: 'fresh' | 'cached'
}

/**
 * Optional caller-supplied summary validation predicate evaluated alongside
 * built-in word, character, and sentence cap checks on both fresh candidates
 * and cached entries.
 */
export type SummaryValidator = (
  summary: string,
  context: SummaryValidationContext,
) => SummaryValidationResult

/**
 * Input for a summarize request.
 */
export interface SummarizeInput {
  /** The source text to summarize. */
  text: string
  /**
   * Approximate target length in words (a soft prompt hint to the model, not
   * enforced in code). For hard limits enforced in code, use {@link maxWords}
   * or {@link maxCharacters}.
   */
  maxLength?: number
  /**
   * HARD cap in words, enforced in code by the provider: the answer is cut
   * back to whole sentences and, when it still runs long, the model is asked
   * again. A summary is never sliced mid-phrase to fit.
   */
  maxWords?: number
  /**
   * HARD cap in characters (counted as trimmed Unicode code points), enforced
   * in code by the provider alongside {@link maxWords} and {@link sentences}.
   * The answer is kept as whole sentences and retried when too long; a summary
   * is never truncated mid-sentence to fit.
   */
  maxCharacters?: number
  /**
   * Maximum number of complete sentences allowed (`1..sentences`, with no
   * trailing fragments). Defaults to `1` for `'tldr'` or when a hard length
   * cap (`maxWords` or `maxCharacters`) is set.
   */
  sentences?: number
  /** Model calls allowed to reach the caps (default 3). */
  attempts?: number
  /**
   * Behavior when capped summarization (`maxWords`, `maxCharacters`, or
   * `sentences`) exhausts all attempts without a compliant summary.
   * - `'throw'` (default): throws when zero complete sentences were returned, or
   *   returns the closest over-cap complete sentence with `withinCap: false`.
   * - `'empty'`: returns `{ summary: '', withinCap: false, attempts, constraints, model, usage }`
   *   instead of throwing or returning an over-cap sentence.
   */
  onCapFailure?: 'throw' | 'empty'
  /** Output shape. Defaults to `'paragraph'`. */
  format?: 'paragraph' | 'bullets' | 'tldr'
  /** Optional angle or extra instructions to steer the summary. */
  focus?: string
  /** AI model override, passed through to the AI provider. */
  model?: string
  /** Named AI provider to use; falls back to the bonded default when omitted. */
  provider?: string
  /** Abort signal to cancel the in-flight AI request. */
  signal?: AbortSignal
  /**
   * Optional caller-supplied summary validation predicate evaluated alongside
   * built-in word, character, and sentence cap checks. Rejecting a candidate
   * triggers bounded retries (up to {@link attempts}) and prevents rejected
   * content from being accepted or cached.
   */
  validateSummary?: SummaryValidator
  /**
   * Optional stable policy identifier hashed into cache keys so summaries
   * produced under distinct validation policies remain isolated in cache.
   */
  policyId?: string
}

/**
 * Result of a summarize request.
 */
export interface SummarizeResult {
  /** The generated summary. */
  summary: string
  /** Token usage reported by the underlying AI provider, when available. */
  usage?: TokenUsage
  /**
   * With `maxWords`, `maxCharacters`, or `sentences`: whether the summary meets
   * all active caps. `false` means every attempt ran long and this is the
   * closest complete-sentence candidate the model gave, never a cut-off one
   * (or `''` when `onCapFailure: 'empty'`).
   */
  withinCap?: boolean
  /** Model calls made. */
  attempts?: number
  /**
   * Actual model id reported by the AI provider's `done` event, or the
   * requested model when the provider omits `provider.model`.
   */
  model?: string
  /**
   * Effective constraints applied to this call (resolved soft `maxLength` hint,
   * hard `maxWords`/`maxCharacters`/`sentences` ceilings, and retry budget).
   */
  constraints?: SummarizeConstraints
  /**
   * Optional safe provenance metadata recording the reusable instruction/prompt
   * text or prompt identifier used to produce this summary (never raw source
   * text, credentials, retry transcripts, or error payloads).
   */
  prompt?: string
  /**
   * Optional machine-readable rejection hint reported when a provider exhausted
   * retries without a valid candidate (`'invalid-output'` when rejected by a
   * validation predicate or `'missing-metadata'` when required provenance
   * metadata was absent).
   */
  rejectionReason?: 'cap-exceeded' | 'invalid-output' | 'missing-metadata'
  /**
   * Optional validation failure message reported when a configured
   * {@link SummaryValidator} rejected all candidate outputs.
   */
  validationError?: string
  /**
   * Optional generation method distinguishing LLM-generated abstractive
   * summaries (`'abstractive'`, default when omitted) from explicitly
   * requested extractive summaries (`'extractive'`).
   */
  method?: 'abstractive' | 'extractive'
}

/**
 * AI summarization provider interface.
 *
 * Implemented by the batteries-included default (composing `@molecule/api-ai`)
 * or by a custom bond package. All implementations return the same normalized
 * `SummarizeResult` regardless of the LLM behind them.
 */
export interface AISummarizationProvider {
  readonly name: string

  /**
   * Summarize the given text.
   *
   * @param input - The source text plus optional shape/length/focus controls.
   * @returns The summary and (when reported) token usage.
   */
  summarize(input: SummarizeInput): Promise<SummarizeResult>
}

/**
 * Config options for an AI summarization bond.
 */
export interface AISummarizationConfig {
  [key: string]: unknown
}

/**
 * Machine-readable reason why strict summarization could not produce a
 * compliant summary.
 */
export type SummaryUnavailableReason =
  | 'empty-input'
  | 'offline-cache-miss'
  | 'provider-missing'
  | 'cap-exceeded'
  | 'invalid-output'
  | 'provider-error'
  | 'missing-metadata'

/**
 * A compliant summary returned by strict summarization helpers.
 */
export interface StrictSummaryAvailable {
  available: true
  summary: string
  model?: string
  /**
   * Optional safe provenance metadata recording the reusable instruction/prompt
   * text or prompt identifier that produced this summary (never raw source
   * text, credentials, retry transcripts, or error payloads).
   */
  prompt?: string
  /**
   * Optional generation method distinguishing LLM-generated abstractive
   * summaries (`'abstractive'`, default when omitted) from explicitly
   * requested extractive summaries (`'extractive'`).
   */
  method?: 'abstractive' | 'extractive'
  cached?: boolean
  key?: string
  attempts?: number
  constraints?: SummarizeConstraints
  usage?: TokenUsage
}

/**
 * An explicit unavailable result returned when strict summarization cannot
 * satisfy all active caps or obtain a valid summary.
 */
export interface StrictSummaryUnavailable {
  available: false
  reason: SummaryUnavailableReason
  model?: string
  cached?: false
  key?: string
  attempts?: number
  constraints?: SummarizeConstraints
  usage?: TokenUsage
  /**
   * Internal diagnostic error detail when a provider failed or validation
   * rejected the entry. Must be sanitized (for example via
   * `sanitizePublicSummaryError`) before emitting to public artifacts such as
   * `summaries.json`.
   */
  error?: string
}

/**
 * Discriminated result returned by strict summarization operations.
 *
 * Callers narrow on `result.available`: `true` guarantees a non-empty summary
 * that passed every active word, character, and sentence constraint; `false`
 * returns a machine-readable `reason` instead of an over-cap or empty string.
 */
export type StrictSummary = StrictSummaryAvailable | StrictSummaryUnavailable

/**
 * Options for {@link summarizeStrict}.
 */
export interface SummarizeStrictOptions {
  /** Optional provider instance to use instead of the bonded default. */
  summarizer?: AISummarizationProvider
  /**
   * Optional ordered fallback list of explicit provider instances to try in
   * caller-specified order. When both `summarizer` and `summarizers` are
   * supplied, `summarizer` is tried first followed by `summarizers` (deduplicating
   * identical references). Passing `summarizers` disables silent fallback to
   * unconfigured or globally bonded providers.
   */
  summarizers?: readonly AISummarizationProvider[]
  /**
   * Optional safe provenance metadata recording the reusable instruction/prompt
   * text or prompt identifier (never raw source text, credentials, retry
   * transcripts, or error payloads).
   */
  prompt?: string
  /**
   * Optional caller-supplied summary validation predicate applied alongside
   * built-in caps. Composed with `input.validateSummary` when both are set.
   */
  validateSummary?: SummaryValidator
  /**
   * Optional stable policy identifier associated with {@link validateSummary}.
   */
  policyId?: string
  /**
   * When `true`, reject candidates lacking a non-empty, non-placeholder
   * `model` (such as `'unknown'` or `'n/a'`) or non-empty `prompt` with
   * `{ available: false, reason: 'missing-metadata' }`, falling through to
   * the next candidate in `summarizers` when present. Defaults to `false`.
   */
  requireMetadata?: boolean
}
