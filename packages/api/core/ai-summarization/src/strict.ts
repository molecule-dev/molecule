/**
 * Deterministic cap validation and strict summarization contract enforcement.
 *
 * Enforces word, character, and sentence ceilings uniformly on any bonded or
 * injected `AISummarizationProvider` and returns a discriminated
 * {@link StrictSummary} so over-cap, truncated, or invalid provider outputs
 * can never leak through as publishable summaries.
 *
 * @module
 */

import type { TokenUsage } from '@molecule/api-ai'

import { getProvider } from './provider.js'
import type {
  AISummarizationProvider,
  StrictSummary,
  StrictSummaryUnavailable,
  SummarizeConstraints,
  SummarizeInput,
  SummarizeStrictOptions,
  SummaryUnavailableReason,
  SummaryValidationContext,
  SummaryValidationResult,
  SummaryValidator,
} from './types.js'

/** Words that never end a finished sentence: a summary ending on one was cut off. */
const FUNCTION_WORDS = new Set(
  'a an the and or but nor of to in on at by for with from into onto as than that which who whose whom is are was were be been its their his her our your my each every this these those so if then'.split(
    ' ',
  ),
)

/** Common abbreviations that introduce a continuation rather than ending a sentence. */
const NON_TERMINAL_ABBREVIATION =
  /(?:^|[\s(])(?:(?:[Ee]\.[Gg]|[Ii]\.[Ee]|[Vv][Ss])|(?:Dr|Mr|Mrs|Ms|Prof))\.$/

/** Non-ASCII terminal sentence punctuation (CJK/Devanagari/Arabic) built via code points. */
const EXTRA_TERMINAL_PUNCT = String.fromCodePoint(0x3002, 0xff01, 0xff1f, 0x0964, 0x061f)
/** Non-ASCII closing quotes/brackets that may trail terminal punctuation. */
const EXTRA_CLOSING_CHARS = String.fromCodePoint(0x201d, 0x2019, 0x300d, 0x300f, 0x3011, 0xff09)
const TERMINAL_PUNCT_END_RE = new RegExp(
  `[.!?${EXTRA_TERMINAL_PUNCT}]["')\\]${EXTRA_CLOSING_CHARS}]*$`,
)
const TRAILING_PUNCT_RE = new RegExp(`[.!?"')\\]${EXTRA_TERMINAL_PUNCT}${EXTRA_CLOSING_CHARS}]+$`)
const FALLBACK_SENTENCE_SPLIT_RE = new RegExp(
  `(?<=[.!?${EXTRA_TERMINAL_PUNCT}]["')\\]${EXTRA_CLOSING_CHARS}]*)\\s+(?=["'(${String.fromCodePoint(0x201c, 0x2018)}]?[A-Z0-9])`,
)

const sentenceSegmenter =
  typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function'
    ? new Intl.Segmenter('en', { granularity: 'sentence' })
    : null

/**
 * Words in a string, counted as whitespace-separated tokens.
 *
 * @param s - Any text.
 * @returns The number of whitespace-separated words.
 */
export function countWords(s: string): number {
  const trimmed = s.trim()
  return trimmed ? trimmed.split(/\s+/).length : 0
}

/**
 * Characters in a string, counted as trimmed Unicode code points (so multibyte
 * UTF-8 text and surrogate-pair emoji each count as one character).
 *
 * @param s - Any text.
 * @returns The number of Unicode code points after trimming outer whitespace.
 */
export function countCharacters(s: string): number {
  const trimmed = s.trim()
  return trimmed ? Array.from(trimmed).length : 0
}

/**
 * Normalizes a positive finite numeric cap to a whole integer.
 *
 * @param value - Optional numeric cap.
 * @returns Positive integer cap, or `undefined`.
 */
function normalizePositiveInt(value: number | undefined): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? Math.floor(value)
    : undefined
}

/** Normalized result of running a {@link SummaryValidator}. */
export interface EvaluatedSummaryValidation {
  readonly valid: boolean
  readonly reason?: string
}

/**
 * Normalizes an optional policy identifier so blank strings behave like omitted.
 *
 * @param policyId - Optional policy identifier.
 * @returns Trimmed non-empty identifier, or `undefined`.
 */
export function normalizeSummaryPolicyId(policyId: unknown): string | undefined {
  if (typeof policyId !== 'string') return undefined
  const trimmed = policyId.trim()
  return trimmed ? trimmed : undefined
}

/**
 * Combines one or more optional policy identifiers into a deterministic
 * cache-key token while deduplicating identical identifiers in order.
 *
 * @param policyIds - Ordered optional policy identifiers.
 * @returns Single identifier when one distinct id is present, a deterministic
 *   composite token when multiple distinct ids apply, or `undefined`.
 */
export function combineSummaryPolicyIds(
  ...policyIds: Array<string | undefined>
): string | undefined {
  const unique: string[] = []
  for (const raw of policyIds) {
    const normalized = normalizeSummaryPolicyId(raw)
    if (normalized && !unique.includes(normalized)) {
      unique.push(normalized)
    }
  }
  if (unique.length === 0) return undefined
  return unique.length === 1 ? unique[0] : unique.join('+')
}

/**
 * Evaluates an optional {@link SummaryValidator} safely without throwing.
 *
 * @param validator - Optional caller-supplied validator predicate.
 * @param summary - Normalized candidate summary text.
 * @param context - Validation context (constraints, input metadata, source).
 * @returns `{ valid: true }` or `{ valid: false, reason? }`.
 */
export function evaluateSummaryValidator(
  validator: SummaryValidator | undefined,
  summary: string,
  context: SummaryValidationContext,
): EvaluatedSummaryValidation {
  if (!validator) return { valid: true }
  let outcome: SummaryValidationResult
  try {
    outcome = validator(summary, context)
  } catch (error) {
    const message = error instanceof Error ? error.message.trim() : String(error).trim()
    return message ? { valid: false, reason: message } : { valid: false }
  }
  if (outcome === true) return { valid: true }
  if (outcome === false) return { valid: false }
  if (typeof outcome === 'string') {
    const trimmed = outcome.trim()
    return trimmed ? { valid: false, reason: trimmed } : { valid: false }
  }
  if (outcome && typeof outcome === 'object') {
    if (outcome.valid === true) return { valid: true }
    const trimmed = typeof outcome.reason === 'string' ? outcome.reason.trim() : ''
    return trimmed ? { valid: false, reason: trimmed } : { valid: false }
  }
  return { valid: false }
}

/**
 * Composes multiple optional {@link SummaryValidator} predicates into one
 * validator that runs each distinct predicate in order and stops on the first
 * rejection.
 *
 * @param validators - Optional validators to combine.
 * @returns A single composed validator, or `undefined` when none are defined.
 */
export function composeSummaryValidators(
  ...validators: Array<SummaryValidator | undefined>
): SummaryValidator | undefined {
  const unique: SummaryValidator[] = []
  for (const validator of validators) {
    if (typeof validator === 'function' && !unique.includes(validator)) {
      unique.push(validator)
    }
  }
  if (unique.length === 0) return undefined
  if (unique.length === 1) return unique[0]
  return (summary, context) => {
    for (const validator of unique) {
      const checked = evaluateSummaryValidator(validator, summary, context)
      if (!checked.valid) {
        return checked.reason ? { valid: false, reason: checked.reason } : { valid: false }
      }
    }
    return true
  }
}

/**
 * Resolves the effective soft and hard constraints for a summarize request.
 *
 * `maxLength` remains a soft word target hint. Setting any hard cap
 * (`maxWords`, `maxCharacters`, `sentences`, or `format: 'tldr'`) activates
 * capped mode with complete-sentence enforcement: `sentences` defaults to `1`
 * (at most 1 complete sentence; when explicitly supplied, `sentences: N` allows
 * `1..N` complete sentences with no trailing fragment) and `maxAttempts`
 * defaults to `3` (minimum `1`). Supplying `validateSummary` also enables
 * bounded retries (`maxAttempts`, default `3`) without forcing a sentence cap
 * when no hard length cap is active.
 *
 * @param input - The summarize request (or its constraint fields).
 * @returns Effective normalized constraints.
 */
export function resolveEffectiveConstraints(
  input: Pick<
    SummarizeInput,
    | 'maxLength'
    | 'maxWords'
    | 'maxCharacters'
    | 'sentences'
    | 'attempts'
    | 'format'
    | 'validateSummary'
  >,
): SummarizeConstraints {
  const maxLength = normalizePositiveInt(input.maxLength)
  const maxWords = normalizePositiveInt(input.maxWords)
  const maxCharacters = normalizePositiveInt(input.maxCharacters)
  const explicitSentences = normalizePositiveInt(input.sentences)
  const hasHardCap = Boolean(
    maxWords || maxCharacters || explicitSentences || input.format === 'tldr',
  )
  const hasValidation = typeof input.validateSummary === 'function'
  const sentences = hasHardCap ? (explicitSentences ?? 1) : undefined
  const maxAttempts =
    hasHardCap || hasValidation
      ? Math.max(
          1,
          typeof input.attempts === 'number' && Number.isFinite(input.attempts)
            ? Math.floor(input.attempts)
            : 3,
        )
      : 1
  return {
    ...(maxLength !== undefined ? { maxLength } : {}),
    ...(maxWords !== undefined ? { maxWords } : {}),
    ...(maxCharacters !== undefined ? { maxCharacters } : {}),
    ...(sentences !== undefined ? { sentences } : {}),
    maxAttempts,
  }
}

/**
 * Splits text into candidate sentence segments while rejoining non-terminal
 * abbreviations such as `e.g.` and `Dr.`.
 *
 * @param s - Trimmed candidate summary text.
 * @returns Ordered sentence segments.
 */
function segmentSentences(s: string): string[] {
  const rawParts = sentenceSegmenter
    ? Array.from(sentenceSegmenter.segment(s), (entry) => entry.segment)
    : s.split(FALLBACK_SENTENCE_SPLIT_RE)
  const merged: string[] = []
  for (const part of rawParts) {
    const trimmed = part.trim()
    if (!trimmed) continue
    const prev = merged[merged.length - 1]
    if (prev && NON_TERMINAL_ABBREVIATION.test(prev)) {
      merged[merged.length - 1] = `${prev} ${trimmed}`
    } else {
      merged.push(trimmed)
    }
  }
  return merged
}

/**
 * Up to the first `n` complete sentences (`1..n`) of a text. A trailing
 * fragment with no terminal punctuation is dropped, never kept or given a full
 * stop.
 *
 * @param s - Cleaned summary text.
 * @param n - Maximum number of complete sentences to keep.
 * @returns Up to `n` complete sentences, or `''` when the text holds no complete sentence.
 */
export function firstSentences(s: string, n: number): string {
  if (!s.trim() || n <= 0) return ''
  const parts = segmentSentences(s)
  const out: string[] = []
  for (const p of parts) {
    if (!TERMINAL_PUNCT_END_RE.test(p) || out.length === n) break
    out.push(p)
  }
  return out.join(' ')
}

/**
 * Whether a summary meets the active caps and reads as finished: at most
 * `maxWords` words, at most `maxCharacters` Unicode code points, terminal
 * punctuation, and a last word that is not a function word.
 *
 * @param s - Candidate summary.
 * @param maxWords - The hard word cap, if any.
 * @param maxCharacters - The hard character cap (trimmed Unicode code points), if any.
 * @returns `true` when the summary can be published as is.
 */
export function meetsCap(s: string, maxWords?: number, maxCharacters?: number): boolean {
  if (!s || !TERMINAL_PUNCT_END_RE.test(s)) return false
  if (maxWords && countWords(s) > maxWords) return false
  if (maxCharacters && countCharacters(s) > maxCharacters) return false
  const last = s.replace(TRAILING_PUNCT_RE, '').split(/\s+/).pop()?.toLowerCase()
  return !!last && !FUNCTION_WORDS.has(last)
}

/**
 * Checks whether a summary satisfies the requested word, character, and
 * sentence caps (at least 1 and at most `sentences` complete sentences, with
 * terminal punctuation, a non-function final word, and no trailing fragments).
 * Any capped request (`maxWords`, `maxCharacters`, `sentences`, or
 * `format: 'tldr'`) defaults `sentences` to `1`.
 *
 * @param summary - Candidate summary text.
 * @param input - Cap-relevant fields from the summarization request.
 * @returns `true` when the summary satisfies every requested cap.
 */
export function satisfiesSummaryCaps(
  summary: string,
  input: Pick<SummarizeInput, 'maxWords' | 'maxCharacters' | 'sentences' | 'format'>,
): boolean {
  const trimmed = summary.trim().replace(/\s+/g, ' ')
  if (!trimmed) return false
  const constraints = resolveEffectiveConstraints(input)
  if (!constraints.maxWords && !constraints.maxCharacters && !constraints.sentences) return true
  if (!meetsCap(trimmed, constraints.maxWords, constraints.maxCharacters)) return false
  if (constraints.sentences) {
    const kept = firstSentences(trimmed, constraints.sentences)
    if (!kept || kept !== trimmed) return false
  }
  return true
}

/**
 * Classifies why a candidate summary failed strict validation against active constraints.
 */
export function classifySummaryFailure(
  summary: string,
  withinCap: boolean | undefined,
  constraints: SummarizeConstraints,
): SummaryUnavailableReason {
  const trimmed = summary.trim().replace(/\s+/g, ' ')
  if (!trimmed) {
    return withinCap === false ? 'cap-exceeded' : 'invalid-output'
  }
  if (withinCap === false) return 'cap-exceeded'
  if (constraints.maxWords && countWords(trimmed) > constraints.maxWords) {
    return 'cap-exceeded'
  }
  if (constraints.maxCharacters && countCharacters(trimmed) > constraints.maxCharacters) {
    return 'cap-exceeded'
  }
  if (constraints.sentences) {
    const segments = segmentSentences(trimmed)
    const completeSegments = segments.filter((seg) => TERMINAL_PUNCT_END_RE.test(seg))
    if (completeSegments.length > constraints.sentences) {
      return 'cap-exceeded'
    }
  }
  return 'invalid-output'
}

const MISSING_PROVIDER_ERROR_RE =
  /not bonded|not configured|no (?:ai|summarization) provider|missing.*(?:api[\s_-]?key|access[\s_-]?key|credentials?)|(?:api[\s_-]?key|access[\s_-]?key)(?:\s*\([^)]*\))?.*(?:missing|required|not set|empty|unset)|\bset\s+[A-Z0-9_]*API_KEY\b/i

const PROVIDER_MISSING_ERROR_KEYS = new Set([
  'config.notConfigured',
  'ai-summarization.error.noProvider',
  'ai-summarization.error.aiProviderMissing',
  'ai.error.noProvider',
])

const PROVIDER_MISSING_ERROR_CODES = new Set([
  'CONFIG_NOT_CONFIGURED',
  'PROVIDER_NOT_CONFIGURED',
  'PROVIDER_MISSING',
  'MISSING_API_KEY',
])

/**
 * Determine whether a thrown provider error indicates a missing/unconfigured
 * provider or missing API key rather than a transient upstream failure.
 *
 * Recognizes typed configuration errors (`errorKey: 'config.notConfigured'`,
 * `ai-summarization.error.noProvider`, `ai-summarization.error.aiProviderMissing`,
 * typed missing-key error codes, and wrapped `cause` chains) as well as missing
 * hosted/vendor API key messages.
 *
 * @param error - Caught error value.
 * @returns `true` when the failure should be classified as `'provider-missing'`.
 */
export function isProviderMissingError(error: unknown): boolean {
  let current: unknown = error
  for (let depth = 0; depth < 5 && current !== null && current !== undefined; depth++) {
    if (typeof current === 'object') {
      const record = current as {
        errorKey?: unknown
        code?: unknown
        name?: unknown
        message?: unknown
        cause?: unknown
      }
      if (typeof record.errorKey === 'string' && PROVIDER_MISSING_ERROR_KEYS.has(record.errorKey)) {
        return true
      }
      if (typeof record.code === 'string' && PROVIDER_MISSING_ERROR_CODES.has(record.code)) {
        return true
      }
      if (record.name === 'ConfigNotConfiguredError') {
        return true
      }
      if (typeof record.message === 'string' && MISSING_PROVIDER_ERROR_RE.test(record.message)) {
        return true
      }
      current = record.cause
      continue
    }
    if (typeof current === 'string' && MISSING_PROVIDER_ERROR_RE.test(current)) {
      return true
    }
    break
  }
  return false
}

/**
 * Creates a standard `AbortError` when an `AbortSignal` lacks `throwIfAborted()`
 * or carries a non-Error abort reason.
 *
 * @param reason - Optional abort reason from `AbortSignal.reason`.
 * @returns An `Error` with `name === 'AbortError'` (or the original `Error` reason).
 */
function createAbortError(reason?: unknown): Error {
  if (reason instanceof Error) return reason
  const message =
    typeof reason === 'string' && reason.trim()
      ? reason.trim()
      : 'The summarization request was aborted.'
  const error = new Error(message)
  error.name = 'AbortError'
  return error
}

/**
 * Returns `true` when `error` represents cancellation or `signal` is aborted.
 *
 * @param error - Caught error value.
 * @param signal - Optional caller `AbortSignal`.
 * @returns `true` if execution was cancelled and must not fall back or retry.
 */
export function isAbortError(error: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true
  if (!error || typeof error !== 'object') return false
  const record = error as { name?: unknown; code?: unknown }
  return record.name === 'AbortError' || record.code === 'ABORT_ERR'
}

/**
 * Throws the signal's abort reason immediately when `signal` is aborted.
 *
 * @param signal - Optional caller `AbortSignal`.
 */
export function throwIfAborted(signal: AbortSignal | undefined): void {
  if (!signal?.aborted) return
  if (typeof signal.throwIfAborted === 'function') {
    signal.throwIfAborted()
  }
  throw createAbortError(signal.reason)
}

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
 * Returns `true` when `value` is a non-empty, non-placeholder summary model id.
 *
 * @param value - Candidate model identifier.
 * @returns `true` if `value` is a valid model identifier.
 */
export function isValidSummaryModel(value: unknown): boolean {
  return normalizeValidSummaryModel(value) !== undefined
}

const SAFE_MISSING_METADATA_ERROR_RE =
  /^Summary(?: for "[^"]+")? is missing required (?:model(?: \(received placeholder "(?:unknown|unknown model|unspecified|unidentified|none|null|undefined|n\/a|na|-)"\))?(?: and )?)?(?:prompt)? metadata$/

/**
 * Maps an internal summary failure reason and optional raw error detail to a
 * safe generic message suitable for public publication outputs (such as
 * `PublishedSummaryUnavailable` or `summaries.json`). Never echoes raw provider
 * exceptions, credentials, or upstream payloads into public artifacts.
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

/**
 * Normalizes optional safe prompt provenance metadata.
 *
 * @param prompt - Optional reusable instruction text or prompt ID.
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
 * @param method - Optional generation method reported by a provider.
 * @returns `'abstractive'`, `'extractive'`, or `undefined`.
 */
function normalizeSummaryMethod(method: unknown): 'abstractive' | 'extractive' | undefined {
  return method === 'abstractive' || method === 'extractive' ? method : undefined
}

/**
 * Sums two optional token usage records across ordered fallback candidates.
 *
 * @param a - Running usage total.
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
 * Resolves the ordered candidate summarizers from explicit options or the
 * bonded default. Passing `summarizer` or `summarizers` disables silent
 * fallback to globally bonded or unconfigured providers.
 *
 * @param options - Strict summarize options.
 * @returns Deduplicated candidate providers in caller-specified order.
 */
function resolveCandidateSummarizers(options: SummarizeStrictOptions): AISummarizationProvider[] {
  const hasExplicit = options.summarizer !== undefined || options.summarizers !== undefined
  if (!hasExplicit) {
    const bonded = getProvider()
    return bonded ? [bonded] : []
  }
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
 * Summarize strictly with uniform cap validation and a discriminated result.
 *
 * Revalidates every candidate against immutable `maxWords`, `maxCharacters`,
 * `sentences`, `validateSummary`, and optional `requireMetadata` checks before
 * returning `{ available: true, summary, model?, prompt?, method? }`. Failures
 * return `{ available: false, reason }` (`'empty-input'`, `'provider-missing'`,
 * `'cap-exceeded'`, `'invalid-output'`, `'missing-metadata'`, `'provider-error'`)
 * instead of throwing or fabricating local prose; `input.signal` aborts fail
 * immediately without fallback. Pass `options.summarizers` for an ordered
 * candidate list with zero silent global fallback.
 *
 * @param input - Source text and shape/cap controls.
 * @param options - Explicit provider(s), prompt metadata, validator, and `requireMetadata`.
 * @returns Discriminated {@link StrictSummary}.
 */
export async function summarizeStrict(
  input: SummarizeInput,
  options: SummarizeStrictOptions = {},
): Promise<StrictSummary> {
  throwIfAborted(input.signal)

  const effectiveValidator = composeSummaryValidators(
    options.validateSummary,
    input.validateSummary,
  )
  const effectivePolicyId = combineSummaryPolicyIds(options.policyId, input.policyId)

  const originalConstraints: Readonly<SummarizeConstraints> = Object.freeze({
    ...resolveEffectiveConstraints({
      ...input,
      ...(effectiveValidator ? { validateSummary: effectiveValidator } : {}),
    }),
  })
  const validationCaps = Object.freeze({
    maxWords: originalConstraints.maxWords,
    maxCharacters: originalConstraints.maxCharacters,
    sentences: originalConstraints.sentences,
    format: input.format,
  })
  const constraintsSnapshot = (): SummarizeConstraints => ({ ...originalConstraints })

  if (typeof input.text !== 'string' || !input.text.trim()) {
    return { available: false, reason: 'empty-input', constraints: constraintsSnapshot() }
  }

  const candidates = resolveCandidateSummarizers(options)
  if (candidates.length === 0) {
    return { available: false, reason: 'provider-missing', constraints: constraintsSnapshot() }
  }

  const requestedModel = input.model?.trim() || undefined
  const requestedProvider = input.provider?.trim() || undefined
  const callerPrompt = normalizePrompt(options.prompt)
  const makeCallInput = (): SummarizeInput => ({
    ...input,
    ...(requestedModel !== undefined ? { model: requestedModel } : { model: undefined }),
    ...(requestedProvider !== undefined
      ? { provider: requestedProvider }
      : { provider: undefined }),
    ...(effectiveValidator ? { validateSummary: effectiveValidator } : {}),
    ...(effectivePolicyId !== undefined ? { policyId: effectivePolicyId } : {}),
    onCapFailure: 'empty',
  })

  let totalAttempts: number | undefined
  let totalUsage: TokenUsage | undefined
  let lastFailure: StrictSummaryUnavailable | undefined
  let lastNonMissingFailure: StrictSummaryUnavailable | undefined

  for (const summarizer of candidates) {
    throwIfAborted(input.signal)

    let result
    try {
      result = await summarizer.summarize(makeCallInput())
    } catch (error) {
      if (isAbortError(error, input.signal)) {
        if (input.signal?.aborted) throwIfAborted(input.signal)
        throw error
      }
      const message = (error instanceof Error ? error.message : String(error)).trim()
      const reason: SummaryUnavailableReason = isProviderMissingError(error)
        ? 'provider-missing'
        : 'provider-error'
      const failure: StrictSummaryUnavailable = {
        available: false,
        reason,
        ...(requestedModel ? { model: requestedModel } : {}),
        constraints: constraintsSnapshot(),
        ...(message ? { error: message } : {}),
      }
      lastFailure = failure
      if (reason !== 'provider-missing') lastNonMissingFailure = failure
      continue
    }

    throwIfAborted(input.signal)

    if (typeof result?.attempts === 'number' && Number.isFinite(result.attempts)) {
      totalAttempts = (totalAttempts ?? 0) + result.attempts
    }
    totalUsage = sumTokenUsage(totalUsage, result?.usage)

    const effectiveModel =
      (typeof result?.model === 'string' ? result.model.trim() : '') || requestedModel
    const rawSummary =
      typeof result?.summary === 'string' ? result.summary.trim().replace(/\s+/g, ' ') : ''

    if (
      !rawSummary ||
      result?.withinCap === false ||
      !satisfiesSummaryCaps(rawSummary, validationCaps)
    ) {
      const reason =
        result?.rejectionReason === 'invalid-output'
          ? 'invalid-output'
          : classifySummaryFailure(rawSummary, result?.withinCap, originalConstraints)
      const validationError =
        typeof result?.validationError === 'string' && result.validationError.trim()
          ? result.validationError.trim()
          : undefined
      const failure: StrictSummaryUnavailable = {
        available: false,
        reason,
        ...(effectiveModel ? { model: effectiveModel } : {}),
        constraints: constraintsSnapshot(),
        ...(validationError ? { error: validationError } : {}),
      }
      lastFailure = failure
      lastNonMissingFailure = failure
      continue
    }

    const customValidation = evaluateSummaryValidator(effectiveValidator, rawSummary, {
      constraints: constraintsSnapshot(),
      text: input.text,
      format: input.format,
      focus: input.focus,
      model: effectiveModel,
      policyId: effectivePolicyId,
      source: 'fresh',
    })
    if (!customValidation.valid) {
      const failure: StrictSummaryUnavailable = {
        available: false,
        reason: 'invalid-output',
        ...(effectiveModel ? { model: effectiveModel } : {}),
        constraints: constraintsSnapshot(),
        ...(customValidation.reason ? { error: customValidation.reason } : {}),
      }
      lastFailure = failure
      lastNonMissingFailure = failure
      continue
    }

    const effectivePrompt = callerPrompt ?? normalizePrompt(result?.prompt)
    const effectiveMethod = normalizeSummaryMethod(result?.method)

    if (options.requireMetadata === true) {
      const validModel = normalizeValidSummaryModel(effectiveModel)
      if (!validModel || !effectivePrompt) {
        const missing: string[] = []
        if (!validModel) {
          missing.push(
            effectiveModel ? `model (received placeholder "${effectiveModel}")` : 'model',
          )
        }
        if (!effectivePrompt) {
          missing.push('prompt')
        }
        const failure: StrictSummaryUnavailable = {
          available: false,
          reason: 'missing-metadata',
          ...(validModel ? { model: validModel } : {}),
          constraints: constraintsSnapshot(),
          error: `Summary is missing required ${missing.join(' and ')} metadata`,
        }
        lastFailure = failure
        lastNonMissingFailure = failure
        continue
      }
      return {
        available: true,
        summary: rawSummary,
        model: validModel,
        prompt: effectivePrompt,
        ...(effectiveMethod ? { method: effectiveMethod } : {}),
        ...(totalAttempts !== undefined ? { attempts: totalAttempts } : {}),
        constraints: constraintsSnapshot(),
        ...(totalUsage ? { usage: totalUsage } : {}),
      }
    }

    return {
      available: true,
      summary: rawSummary,
      ...(effectiveModel ? { model: effectiveModel } : {}),
      ...(effectivePrompt ? { prompt: effectivePrompt } : {}),
      ...(effectiveMethod ? { method: effectiveMethod } : {}),
      ...(totalAttempts !== undefined ? { attempts: totalAttempts } : {}),
      constraints: constraintsSnapshot(),
      ...(totalUsage ? { usage: totalUsage } : {}),
    }
  }

  const chosen = lastNonMissingFailure ?? lastFailure
  return {
    available: false,
    reason: chosen?.reason ?? 'provider-missing',
    ...(chosen?.model ? { model: chosen.model } : {}),
    ...(totalAttempts !== undefined ? { attempts: totalAttempts } : {}),
    constraints: constraintsSnapshot(),
    ...(totalUsage ? { usage: totalUsage } : {}),
    ...(chosen?.error ? { error: chosen.error } : {}),
  }
}
