/**
 * Default (`llm`) AI summarization provider.
 *
 * Composes the swappable `ai` chat bond (`@molecule/api-ai`) with a summarizer
 * system prompt built from the requested format / length / focus. It has no
 * vendor of its own: whatever LLM the app bonds under `ai` powers it, so
 * summarization is prompt orchestration over the bonded model, not a separate
 * vendor integration.
 *
 * @module
 */

import {
  type AIProvider,
  type ChatParams,
  getProviderByName as getAIProviderByName,
  requireProvider as requireAIProvider,
  type TokenUsage,
} from '@molecule/api-ai'
import {
  type AISummarizationProvider,
  combineSummaryPolicyIds,
  composeSummaryValidators,
  countCharacters,
  countWords,
  evaluateSummaryValidator,
  firstSentences,
  meetsCap,
  resolveEffectiveConstraints,
  type SummarizeConstraints,
  type SummarizeInput,
  type SummarizeResult,
  type SummaryValidator,
  throwIfAborted,
} from '@molecule/api-ai-summarization'
import { t } from '@molecule/api-i18n'

import {
  inheritSummarizerIdentity,
  registerLlmProviderConfig,
  resolveSummarizerIdentity,
} from './provider-config.js'

export { countCharacters, countWords, firstSentences, meetsCap, resolveEffectiveConstraints }

/**
 * Collects a non-streaming chat completion into a single string, usage, and
 * provider-reported model id.
 *
 * Shared shape for AI-composed providers (summarization, translation, ...):
 * iterate the provider's event stream, concatenate `text` events, capture the
 * final `done` event's usage and `provider.model`, and surface an `error` event
 * as a thrown error.
 *
 * @param ai - The resolved AI provider to drive.
 * @param params - Chat parameters (the caller forces non-streaming).
 * @returns The concatenated text, final token usage, and reported model id (when available).
 */
async function complete(
  ai: AIProvider,
  params: ChatParams,
): Promise<{ text: string; usage?: TokenUsage; model?: string }> {
  throwIfAborted(params.signal)
  let text = ''
  let usage: TokenUsage | undefined
  let model: string | undefined
  for await (const event of ai.chat(params)) {
    throwIfAborted(params.signal)
    if (event.type === 'text') {
      text += event.content
    } else if (event.type === 'done') {
      usage = event.usage
      const reportedModel = event.provider?.model?.trim()
      if (reportedModel) model = reportedModel
    } else if (event.type === 'error') {
      throw new Error(
        t(
          'ai-summarization.error.aiFailed',
          { message: event.message },
          { defaultValue: 'AI summarization failed: {{message}}' },
        ),
      )
    }
  }
  throwIfAborted(params.signal)
  return { text, usage, model }
}

/**
 * Builds the summarizer system prompt from the requested shape/length/focus.
 *
 * @param input - The summarize controls.
 * @returns A system prompt string for the AI chat call.
 */
function buildSystemPrompt(input: SummarizeInput): string {
  const format = input.format ?? 'paragraph'
  const shape =
    format === 'bullets'
      ? 'a concise bulleted list'
      : format === 'tldr'
        ? 'a single-sentence TL;DR'
        : 'a concise paragraph'

  const lines = [`You are an expert summarizer. Produce ${shape} summary of the user's text.`]
  if (typeof input.maxLength === 'number' && input.maxLength > 0) {
    lines.push(`Keep it to roughly ${input.maxLength} words max.`)
  }
  if (input.focus) {
    lines.push(`Focus on: ${input.focus}`)
  }
  lines.push('Return only the summary, with no preamble, labels, or commentary.')
  return lines.join('\n')
}

/**
 * Configuration for {@link createProvider}.
 */
export interface LlmSummarizationConfig {
  /**
   * The `ai` provider this provider composes: an already-resolved provider
   * instance, or the name of one to resolve at call time. Defaults to the
   * bonded singleton of `@molecule/api-ai`.
   */
  aiProvider?: AIProvider | string
  /** Default model for every summarize call. A call's own `model` wins. */
  model?: string
  /**
   * Default bounded retry budget when hard caps or `validateSummary` are
   * active and callers omit `input.attempts` (defaults to `3`, minimum `1`).
   */
  maxAttempts?: number
  /**
   * Optional caller-supplied summary validation predicate evaluated alongside
   * built-in caps during bounded retries and cache reads.
   */
  validateSummary?: SummaryValidator
  /**
   * Optional stable policy identifier hashed into cache keys so providers with
   * distinct validation policies remain isolated in cache.
   */
  policyId?: string
}

/**
 * Creates an LLM summarization provider.
 *
 * Composes the `ai` chat provider (`@molecule/api-ai`): an AI provider MUST be
 * bonded first (`bond('ai', <provider>)`), or `summarize()` throws, unless
 * `config.aiProvider` supplies one directly. The module-level `provider` is
 * this factory with no config.
 *
 * Capped defaults: `1` complete sentence (`constraints.sentences ?? 1`), `3`
 * attempts (`constraints.maxAttempts ?? 3`). Runs `cleanSummary()` and
 * `firstSentences()` without mid-sentence slicing, validates caps, and retries.
 * Checks `meetsCap()` and `validateSummary` with measured feedback, throwing on
 * exhaustion unless `onCapFailure: 'empty'`.
 *
 * Transport vs provenance metadata:
 * - `input.text` is sent as the first `user` message in `params.messages`.
 * - `input.focus` is incorporated into `params.system` (`Focus on: ...`) and
 *   hashed into `summaryKey()` / `summaryContentKey()`.
 * - `options.prompt` on `summarizeCachedStrict()` / `createPublishedSummaries()`
 *   is recorded provenance metadata only (never sent in `params.messages` or
 *   `params.system`, and not hashed into cache keys).
 * - `result.prompt` returns the provider's generated system instructions
 *   (from `format`, active caps ~70% word / ~75% char target, `sentences`, and
 *   `input.focus`).
 * - Retry feedback appends additional `assistant` and `user` messages to
 *   `params.messages` while keeping `params.system` intact.
 *
 * @param config - Optional `ai` provider, default model, retry cap, and validator policy.
 * @returns An `AISummarizationProvider` composed over the `ai` bond.
 */
export function createProvider(config: LlmSummarizationConfig = {}): AISummarizationProvider {
  const resolvedConfig: LlmSummarizationConfig = { ...config }
  const instance: AISummarizationProvider = {
    name: 'llm',
    async summarize(input: SummarizeInput): Promise<SummarizeResult> {
      throwIfAborted(input.signal)
      let ai: AIProvider | null
      if (resolvedConfig.aiProvider && typeof resolvedConfig.aiProvider === 'object') {
        ai = resolvedConfig.aiProvider
      } else {
        const named =
          input.provider ??
          (typeof resolvedConfig.aiProvider === 'string' ? resolvedConfig.aiProvider : undefined)
        ai = named ? getAIProviderByName(named) : requireAIProvider()
      }
      if (!ai) {
        throw Object.assign(
          new Error(
            t(
              'ai-summarization.error.aiProviderMissing',
              {
                provider:
                  input.provider ??
                  (typeof resolvedConfig.aiProvider === 'string' ? resolvedConfig.aiProvider : ''),
              },
              {
                defaultValue:
                  'AI provider "{{provider}}" is not bonded. Bond it before summarizing.',
              },
            ),
          ),
          { errorKey: 'ai-summarization.error.aiProviderMissing' },
        )
      }

      const requestedModel = input.model?.trim() || resolvedConfig.model?.trim() || undefined
      const effectiveAttempts = input.attempts ?? resolvedConfig.maxAttempts
      const effectiveValidator = composeSummaryValidators(
        resolvedConfig.validateSummary,
        input.validateSummary,
      )
      const effectivePolicyId = combineSummaryPolicyIds(resolvedConfig.policyId, input.policyId)
      const resolved: SummarizeInput = {
        ...input,
        model: requestedModel,
        ...(effectiveAttempts !== undefined ? { attempts: effectiveAttempts } : {}),
        ...(effectiveValidator ? { validateSummary: effectiveValidator } : {}),
        ...(effectivePolicyId !== undefined ? { policyId: effectivePolicyId } : {}),
      }
      const constraints = resolveEffectiveConstraints(resolved)
      if (
        !constraints.maxWords &&
        !constraints.maxCharacters &&
        !constraints.sentences &&
        !effectiveValidator
      ) {
        const system = buildSystemPrompt(resolved)
        const params: ChatParams = {
          messages: [{ role: 'user', content: resolved.text }],
          system,
          model: resolved.model,
          stream: false,
          signal: resolved.signal,
        }
        const { text, usage, model } = await complete(ai, params)
        const effectiveModel = model ?? resolved.model
        return {
          summary: text.trim(),
          attempts: 1,
          constraints,
          prompt: system,
          ...(effectiveModel ? { model: effectiveModel } : {}),
          usage,
        }
      }
      return summarizeCapped(ai, resolved, constraints, effectiveValidator, effectivePolicyId)
    },
  }
  registerLlmProviderConfig(instance, resolvedConfig)
  return instance
}

/**
 * Default AI summarization provider.
 *
 * Composes the bonded `ai` chat provider (`@molecule/api-ai`): an AI provider
 * MUST be bonded first (`bond('ai', <provider>)`), or `summarize()` throws. Bond
 * it with `bond('ai-summarization', provider)`; swap in a custom
 * `AISummarizationProvider` to replace it without touching call sites.
 */
export const provider: AISummarizationProvider = createProvider()

/**
 * Cleans and normalizes raw LLM summary output: strips `<think>`/`<thinking>`
 * blocks, collapses whitespace/line breaks, removes leading `TL;DR:`/`Summary:`
 * labels, strips outer quotes/bold, and unwraps inline markdown (backticks,
 * bold, emphasis, `[links](url)`).
 *
 * @param raw - The model's answer.
 * @returns The normalized plain-text summary.
 */
export function cleanSummary(raw: string): string {
  let s = raw.replace(/<think(?:ing)?>[\s\S]*?<\/think(?:ing)?>/gi, '')
  s = s.replace(/\s+/g, ' ').trim()
  s = s.replace(/^(?:\*\*)?(?:tl;?\s?dr|summary)(?:\*\*)?\s*[:\-\u2013\u2014]\s*/i, '')
  s = s.replace(/^(\*\*|__|["“'‘])+/, '').replace(/(\*\*|__|["”'’])+$/, '')
  // A summary is plain text: markdown the model added (`code`, **bold**, _em_,
  // [links](url)) would show literally wherever the summary is displayed.
  s = s
    .replace(/`([^`]*)`/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/__([^_]+)__/g, '$1')
    .replace(/(^|[\s(])[*_]([^*_\s][^*_]*?)[*_](?=[\s).,;:!?]|$)/g, '$1$2')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/`/g, '')
  return s.trim()
}

/**
 * Formats the system-prompt length guidance for active hard caps.
 *
 * @param maxWords - Hard word ceiling, if any.
 * @param maxCharacters - Hard character ceiling, if any.
 * @returns Prompt fragment describing the target and hard ceilings.
 */
function formatCapGuidance(maxWords?: number, maxCharacters?: number): string {
  // Models treat a stated maximum as the target and land on it exactly, so ask
  // for a length well under each cap; the caps themselves are enforced in code.
  const wordPart = maxWords
    ? `about ${Math.min(maxWords, Math.max(5, Math.round(maxWords * 0.7)))} words (never more than ${maxWords})`
    : ''
  const charPart = maxCharacters
    ? `about ${Math.min(maxCharacters, Math.max(12, Math.round(maxCharacters * 0.75)))} characters (never more than ${maxCharacters} characters)`
    : ''
  if (wordPart && charPart) return ` of ${wordPart} and ${charPart}`
  if (wordPart) return ` of ${wordPart}`
  if (charPart) return ` of ${charPart}`
  return ''
}

/**
 * Formats the hard ceiling phrase used in retry prompts.
 *
 * @param maxWords - Hard word ceiling, if any.
 * @param maxCharacters - Hard character ceiling, if any.
 * @returns Retry clause naming every active ceiling.
 */
function formatRetryCapClause(maxWords?: number, maxCharacters?: number): string {
  if (maxWords && maxCharacters) {
    return ` of at most ${maxWords} words and at most ${maxCharacters} characters`
  }
  if (maxWords) return ` of at most ${maxWords} words`
  if (maxCharacters) return ` of at most ${maxCharacters} characters`
  return ''
}

/**
 * Ranks an over-cap candidate by how closely it approaches the active word and
 * character ceilings so fallback selection chooses the shortest compliant-shape
 * complete sentence without slicing.
 *
 * @param text - Candidate complete-sentence summary.
 * @param maxWords - Active word ceiling, if any.
 * @param maxCharacters - Active character ceiling, if any.
 * @returns Non-negative overflow score (lower is closer to the caps).
 */
function capOverflowScore(text: string, maxWords?: number, maxCharacters?: number): number {
  const words = countWords(text)
  const chars = countCharacters(text)
  if (maxWords && maxCharacters) {
    return Math.max(0, words / maxWords - 1) + Math.max(0, chars / maxCharacters - 1)
  }
  if (maxCharacters) return chars
  return words
}

/**
 * Summarize under hard caps and/or a caller validation predicate: ask, keep
 * whole sentences when capped, re-ask up to `constraints.maxAttempts` (default
 * `3`) when caps or validation fail, and never slice a sentence to fit or
 * accept validator-rejected text.
 *
 * @param ai - The resolved AI provider.
 * @param input - The request (`input.focus` steers the model prompt directly).
 * @param constraints - Effective normalized constraints (`maxWords`, `maxCharacters`, `sentences`, `maxAttempts`).
 * @param validator - Optional caller-supplied summary validator predicate.
 * @param policyId - Optional policy identifier associated with `validator`.
 * @returns The summary, whether it met all constraints, effective constraints, calls made, and summed usage.
 */
async function summarizeCapped(
  ai: AIProvider,
  input: SummarizeInput,
  constraints: SummarizeConstraints,
  validator?: SummaryValidator,
  policyId?: string,
): Promise<SummarizeResult> {
  const wordCap = constraints.maxWords
  const charCap = constraints.maxCharacters
  const hasCaps = Boolean(wordCap || charCap || constraints.sentences)
  const sentences = constraints.sentences ?? 1
  const attempts = constraints.maxAttempts ?? 3
  const shape = sentences === 1 ? 'one sentence' : `at most ${sentences} sentences`
  const system = hasCaps
    ? [
        `Summarize the user's text in ${shape}${formatCapGuidance(wordCap, charCap)}, stating what the text does or says.`,
        input.focus ? `Focus on: ${input.focus}` : '',
        'Reply with the summary only: no preamble, no label, no quotes, no markdown.',
      ]
        .filter(Boolean)
        .join('\n')
    : buildSystemPrompt(input)
  const retryCapClause = formatRetryCapClause(wordCap, charCap)
  const messages: ChatParams['messages'] = [{ role: 'user', content: input.text }]
  const candidates: Array<{ text: string; model?: string }> = []
  const prefixCandidates: Array<{ text: string; model?: string }> = []
  let usage: TokenUsage | undefined
  let lastModel: string | undefined = input.model?.trim() || undefined
  let lastValidationError: string | undefined
  let sawValidationRejection = false
  let sawCapFailure = false

  for (let i = 0; i < attempts; i++) {
    throwIfAborted(input.signal)
    // No temperature (several current models reject it) and a generous output
    // budget: a model that reasons before answering can spend a small budget
    // entirely on hidden reasoning and return no text at all.
    const r = await complete(ai, {
      messages,
      system,
      model: input.model,
      maxTokens: Math.max(2048, (wordCap ?? 60) * 16),
      stream: false,
      signal: input.signal,
    })
    usage = addUsage(usage, r.usage)
    const attemptModel =
      (typeof r.model === 'string' && r.model.trim() ? r.model.trim() : undefined) ??
      (input.model?.trim() || undefined)
    if (attemptModel) lastModel = attemptModel

    const cleaned = hasCaps ? cleanSummary(r.text) : r.text.trim()
    const kept = hasCaps ? firstSentences(cleaned, sentences) : cleaned
    const capsOk = hasCaps ? meetsCap(kept, wordCap, charCap) : kept.length > 0

    if (capsOk) {
      const checked = evaluateSummaryValidator(validator, kept, {
        constraints,
        text: input.text,
        format: input.format,
        focus: input.focus,
        model: attemptModel,
        policyId,
        source: 'fresh',
      })
      if (checked.valid) {
        return {
          summary: kept,
          withinCap: true,
          attempts: i + 1,
          constraints,
          prompt: system,
          ...(attemptModel ? { model: attemptModel } : {}),
          usage,
        }
      }
      sawValidationRejection = true
      lastValidationError = checked.reason ?? 'Summary did not satisfy validation policy.'
      messages.push({ role: 'assistant', content: cleaned || '(no answer)' })
      messages.push({
        role: 'user',
        content: checked.reason
          ? hasCaps
            ? `That summary was rejected: ${checked.reason} Rewrite it as ${shape}${retryCapClause}, ending with a full stop. Reply with the summary only.`
            : `That summary was rejected: ${checked.reason} Rewrite the summary. Reply with the summary only.`
          : hasCaps
            ? `That summary did not satisfy the required policy. Rewrite it as ${shape}${retryCapClause}, ending with a full stop. Reply with the summary only.`
            : 'That summary did not satisfy the required policy. Rewrite the summary. Reply with the summary only.',
      })
      continue
    }

    sawCapFailure = true
    if (kept) {
      prefixCandidates.push({ text: kept, model: attemptModel })
      if (!validator) {
        candidates.push({ text: kept, model: attemptModel })
      }
    }
    messages.push({ role: 'assistant', content: cleaned || '(no answer)' })
    const measured =
      wordCap && charCap
        ? `${countWords(kept)} words and ${countCharacters(kept)} characters`
        : charCap
          ? `${countCharacters(kept)} characters`
          : `${countWords(kept)} words`
    messages.push({
      role: 'user',
      content: hasCaps
        ? kept
          ? `That is ${measured}. Rewrite it as ${shape}${retryCapClause}, ending with a full stop. Reply with the summary only.`
          : `Reply with the summary only, as ${shape}${retryCapClause}.`
        : 'Reply with a non-empty summary only.',
    })
  }

  // Every attempt ran long: check whether a shorter leading prefix of complete
  // sentences fits all active caps AND any configured validator.
  // Never substitute another attempt's model onto a candidate that lacked one.
  if (hasCaps && sentences > 1) {
    for (const c of prefixCandidates) {
      for (let k = sentences - 1; k >= 1; k--) {
        const prefix = firstSentences(c.text, k)
        if (!meetsCap(prefix, wordCap, charCap)) continue
        const model = c.model
        const checked = evaluateSummaryValidator(validator, prefix, {
          constraints,
          text: input.text,
          format: input.format,
          focus: input.focus,
          model,
          policyId,
          source: 'fresh',
        })
        if (checked.valid) {
          return {
            summary: prefix,
            withinCap: true,
            attempts,
            constraints,
            prompt: system,
            ...(model ? { model } : {}),
            usage,
          }
        }
      }
    }
  }

  const shortest = [...candidates].sort((a, b) => {
    const scoreDiff =
      capOverflowScore(a.text, wordCap, charCap) - capOverflowScore(b.text, wordCap, charCap)
    if (scoreDiff !== 0) return scoreDiff
    const charDiff = countCharacters(a.text) - countCharacters(b.text)
    return charDiff !== 0 ? charDiff : countWords(a.text) - countWords(b.text)
  })[0]

  if (!shortest) {
    const rejectedOnlyByValidator = sawValidationRejection && !sawCapFailure
    if (input.onCapFailure === 'empty') {
      return {
        summary: '',
        withinCap: false,
        attempts,
        constraints,
        ...(lastModel ? { model: lastModel } : {}),
        ...(rejectedOnlyByValidator || sawValidationRejection
          ? {
              rejectionReason: (sawValidationRejection && (!hasCaps || !sawCapFailure)
                ? 'invalid-output'
                : 'cap-exceeded') as 'cap-exceeded' | 'invalid-output',
              ...(lastValidationError ? { validationError: lastValidationError } : {}),
            }
          : {}),
        usage,
      }
    }
    if (sawValidationRejection && lastValidationError) {
      throw new Error(
        `The AI provider returned no summary satisfying the validation policy after ${attempts} attempts: ${lastValidationError}`,
      )
    }
    throw new Error(
      t(
        'ai-summarization.error.noText',
        { attempts },
        { defaultValue: 'The AI provider returned no usable summary after {{attempts}} attempts.' },
      ),
    )
  }
  // Retain ONLY the chosen candidate's own attempt model (never borrow lastModel
  // from a later attempt that produced a different response).
  const shortestModel = shortest.model
  if (input.onCapFailure === 'empty') {
    return {
      summary: '',
      withinCap: false,
      attempts,
      constraints,
      ...(shortestModel ? { model: shortestModel } : {}),
      usage,
    }
  }
  return {
    summary: shortest.text,
    withinCap: false,
    attempts,
    constraints,
    ...(shortestModel ? { model: shortestModel } : {}),
    usage,
  }
}

/** Options for {@link decorateSummarizer}. */
export interface DecorateSummarizerOptions {
  /** Optional provider name override (defaults to `base.name`). */
  readonly name?: string
  /** Optional default model override (forwarded to calls and reflected in cache keys). */
  readonly model?: string
  /** Optional cache provider identity override (omit for transparent decoration). */
  readonly provider?: string
  /** Optional default bounded retry count when callers omit `input.attempts`. */
  readonly maxAttempts?: number
  /** Optional stable policy identifier hashed into cache keys so distinct policies stay isolated. */
  readonly policyId?: string
  /** Optional caller validation predicate evaluated on both fresh and cached summaries. */
  readonly validateSummary?: SummaryValidator
  /**
   * Optional call middleware invoked around `next(effectiveInput)`.
   * Useful for telemetry, logging, or controlled input overrides without losing
   * the wrapped provider's cache identity.
   */
  readonly summarize?: (
    input: SummarizeInput,
    next: (input: SummarizeInput) => Promise<SummarizeResult>,
  ) => Promise<SummarizeResult>
}

/** Options for {@link withSummaryPolicy}. */
export interface SummaryPolicyOptions {
  /** Stable policy identifier hashed into cache keys (alias of `policyId`). */
  readonly id?: string
  /** Stable policy identifier hashed into cache keys (alias of `id`). */
  readonly policyId?: string
  /** Optional default model override for this policy. */
  readonly model?: string
  /** Optional default bounded retry budget (`attempts`, minimum `1`). */
  readonly maxAttempts?: number
  /** Validation predicate applied to both fresh candidates and cached rows (alias of `validateSummary`). */
  readonly validate?: SummaryValidator
  /** Validation predicate applied to both fresh candidates and cached rows (alias of `validate`). */
  readonly validateSummary?: SummaryValidator
}

/**
 * Wraps an `AISummarizationProvider` while preserving its underlying LLM config
 * and cache-key identity (`aiProvider`, `model`, `policyId`, `validateSummary`,
 * `maxAttempts`).
 *
 * Transparent decorators (such as logging, telemetry, or adjusting
 * `maxAttempts` without changing `model` or `policyId`) reuse the exact same
 * cache key as `base`. Supplying `model` or `policyId` isolates cached entries
 * under that distinct model or policy. Supplying `validateSummary` enforces the
 * predicate consistently across both fresh retries and cached reads so rejected
 * content is never accepted as `withinCap: true` or cached.
 *
 * @param base - Underlying summarization provider to wrap.
 * @param options - Optional overrides, validation policy, retry budget, or call middleware.
 * @returns Decorated `AISummarizationProvider` preserving cache identity.
 */
export function decorateSummarizer(
  base: AISummarizationProvider,
  options: DecorateSummarizerOptions = {},
): AISummarizationProvider {
  const baseIdentity = resolveSummarizerIdentity(base)
  const isLlmBacked = baseIdentity.llmConfig !== undefined
  const defaultModel = options.model?.trim() || undefined
  const defaultProvider = options.provider?.trim() || undefined
  const defaultPolicyId = options.policyId?.trim() || undefined
  const defaultMaxAttempts =
    typeof options.maxAttempts === 'number' &&
    Number.isFinite(options.maxAttempts) &&
    options.maxAttempts >= 1
      ? Math.floor(options.maxAttempts)
      : undefined
  const ownValidator = options.validateSummary

  const decorated: AISummarizationProvider = {
    name: options.name?.trim() || base.name,
    async summarize(input: SummarizeInput): Promise<SummarizeResult> {
      throwIfAborted(input.signal)
      const effectiveModel = input.model?.trim() || defaultModel
      const effectiveAttempts = input.attempts ?? defaultMaxAttempts
      const effectiveValidator = composeSummaryValidators(ownValidator, input.validateSummary)
      const effectivePolicyId = combineSummaryPolicyIds(defaultPolicyId, input.policyId)
      const effectiveInput: SummarizeInput = {
        ...input,
        ...(effectiveModel !== undefined ? { model: effectiveModel } : {}),
        ...(effectiveAttempts !== undefined ? { attempts: effectiveAttempts } : {}),
        ...(effectiveValidator ? { validateSummary: effectiveValidator } : {}),
        ...(effectivePolicyId !== undefined ? { policyId: effectivePolicyId } : {}),
      }

      const invoke = (req: SummarizeInput): Promise<SummarizeResult> =>
        options.summarize
          ? options.summarize(req, (forwarded) => base.summarize(forwarded))
          : base.summarize(req)

      if (!effectiveValidator || isLlmBacked) {
        const result = await invoke(effectiveInput)
        if (!effectiveValidator) return result

        const constraints = resolveEffectiveConstraints(effectiveInput)
        const normalized =
          typeof result?.summary === 'string' ? result.summary.trim().replace(/\s+/g, ' ') : ''
        if (!normalized || result?.withinCap === false) {
          if (effectiveInput.onCapFailure === 'empty') {
            return {
              ...result,
              summary: '',
              withinCap: false,
            }
          }
          return { ...result, withinCap: false }
        }
        const checked = evaluateSummaryValidator(effectiveValidator, normalized, {
          constraints,
          text: effectiveInput.text,
          format: effectiveInput.format,
          focus: effectiveInput.focus,
          model: result.model ?? effectiveModel,
          policyId: effectivePolicyId,
          source: 'fresh',
        })
        if (checked.valid) return result
        if (effectiveInput.onCapFailure === 'empty') {
          return {
            ...result,
            summary: '',
            withinCap: false,
            rejectionReason: 'invalid-output',
            ...(checked.reason ? { validationError: checked.reason } : {}),
          }
        }
        throw new Error(checked.reason ?? 'Summary rejected by validation policy.')
      }

      // Custom non-LLM provider wrapped with a validator: bound retries cleanly here
      // and never return rejected content as accepted.
      const constraints = resolveEffectiveConstraints(effectiveInput)
      const maxAttempts = constraints.maxAttempts ?? 3
      let totalAttempts = 0
      let totalUsage: TokenUsage | undefined
      let lastModel = effectiveModel
      let lastReason: string | undefined
      let rejectedByValidator = false

      for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
        throwIfAborted(effectiveInput.signal)
        const result = await invoke({ ...effectiveInput, attempts: 1 })
        throwIfAborted(effectiveInput.signal)
        totalAttempts +=
          typeof result?.attempts === 'number' && Number.isFinite(result.attempts)
            ? result.attempts
            : 1
        totalUsage = addUsage(totalUsage, result?.usage)
        const attemptModel =
          (typeof result?.model === 'string' && result.model.trim()
            ? result.model.trim()
            : undefined) ?? effectiveModel
        if (attemptModel) {
          lastModel = attemptModel
        }
        const normalized =
          typeof result?.summary === 'string' ? result.summary.trim().replace(/\s+/g, ' ') : ''
        if (!normalized || result?.withinCap === false) {
          if (result?.rejectionReason === 'invalid-output') {
            rejectedByValidator = true
            if (result.validationError) lastReason = result.validationError
          }
          continue
        }
        const checked = evaluateSummaryValidator(effectiveValidator, normalized, {
          constraints,
          text: effectiveInput.text,
          format: effectiveInput.format,
          focus: effectiveInput.focus,
          model: attemptModel,
          policyId: effectivePolicyId,
          source: 'fresh',
        })
        if (checked.valid) {
          const accepted: SummarizeResult = {
            ...result,
            summary: normalized,
            withinCap: true,
            attempts: totalAttempts,
            constraints,
            ...(attemptModel ? { model: attemptModel } : {}),
            ...(totalUsage ? { usage: totalUsage } : {}),
          }
          if (!attemptModel) delete accepted.model
          return accepted
        }
        rejectedByValidator = true
        lastReason = checked.reason ?? 'Summary did not satisfy validation policy.'
      }

      if (effectiveInput.onCapFailure === 'empty') {
        return {
          summary: '',
          withinCap: false,
          attempts: totalAttempts,
          constraints,
          ...(lastModel ? { model: lastModel } : {}),
          ...(rejectedByValidator
            ? {
                rejectionReason: 'invalid-output',
                ...(lastReason ? { validationError: lastReason } : {}),
              }
            : { rejectionReason: 'cap-exceeded' }),
          ...(totalUsage ? { usage: totalUsage } : {}),
        }
      }
      throw new Error(
        lastReason
          ? `Summary rejected by validation policy after ${totalAttempts} attempts: ${lastReason}`
          : `The AI provider returned no usable summary after ${totalAttempts} attempts.`,
      )
    },
  }

  return inheritSummarizerIdentity(decorated, base, {
    ...(defaultModel !== undefined ? { model: defaultModel } : {}),
    ...(defaultProvider !== undefined ? { provider: defaultProvider } : {}),
    ...(defaultPolicyId !== undefined ? { policyId: defaultPolicyId } : {}),
    ...(ownValidator !== undefined ? { validateSummary: ownValidator } : {}),
    ...(defaultMaxAttempts !== undefined ? { maxAttempts: defaultMaxAttempts } : {}),
  })
}

/**
 * Attaches a bounded retry budget, optional model override, and/or validation
 * policy to an `AISummarizationProvider` while preserving its underlying cache
 * identity.
 *
 * When `id`/`policyId` and `model` are omitted, the wrapped provider reuses the
 * exact same cache key as `base` while revalidating both fresh outputs and
 * cached rows against `validate` / `validateSummary`. When `id`/`policyId` or
 * `model` is set, cached summaries remain isolated under that policy or model.
 *
 * @param base - Underlying summarization provider.
 * @param policy - Policy options (`id`/`policyId`, `model`, `maxAttempts`, `validate`/`validateSummary`).
 * @returns Policy-enforcing `AISummarizationProvider` preserving cache identity.
 */
export function withSummaryPolicy(
  base: AISummarizationProvider,
  policy: SummaryPolicyOptions,
): AISummarizationProvider {
  const policyId = combineSummaryPolicyIds(policy.id, policy.policyId)
  const validateSummary = composeSummaryValidators(policy.validate, policy.validateSummary)
  return decorateSummarizer(base, {
    ...(policy.model !== undefined ? { model: policy.model } : {}),
    ...(policy.maxAttempts !== undefined ? { maxAttempts: policy.maxAttempts } : {}),
    ...(policyId !== undefined ? { policyId } : {}),
    ...(validateSummary !== undefined ? { validateSummary } : {}),
  })
}

/**
 * Sums two usage records.
 *
 * @param a - Running total.
 * @param b - This call's usage.
 * @returns The sum (or whichever is defined).
 */
function addUsage(a?: TokenUsage, b?: TokenUsage): TokenUsage | undefined {
  if (!a) return b
  if (!b) return a
  return {
    ...a,
    inputTokens: a.inputTokens + b.inputTokens,
    outputTokens: a.outputTokens + b.outputTokens,
  }
}
