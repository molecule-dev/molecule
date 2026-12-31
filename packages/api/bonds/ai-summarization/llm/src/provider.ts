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
  countCharacters,
  countWords,
  firstSentences,
  meetsCap,
  resolveEffectiveConstraints,
  type SummarizeConstraints,
  type SummarizeInput,
  type SummarizeResult,
  throwIfAborted,
} from '@molecule/api-ai-summarization'
import { t } from '@molecule/api-i18n'

import { registerLlmProviderConfig } from './provider-config.js'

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
}

/**
 * Creates an LLM summarization provider.
 *
 * Composes the `ai` chat provider (`@molecule/api-ai`): an AI provider MUST be
 * bonded first (`bond('ai', <provider>)`), or `summarize()` throws, unless
 * `config.aiProvider` supplies one directly (how a hosted handler injects its
 * own provider). The module-level `provider` is this factory with no config.
 *
 * When hard caps (`maxWords`, `maxCharacters`, or `sentences`) are active, the
 * provider already runs a bounded cap-retry loop up to `input.attempts`
 * (`constraints.maxAttempts`, default `3`) with length-calibrated feedback and
 * whole-sentence prefix checks, so callers do not need nested retry wrappers.
 *
 * @param config - Optional `ai` provider and default model.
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
      const resolved = { ...input, model: requestedModel }
      const constraints = resolveEffectiveConstraints(resolved)
      if (!constraints.maxWords && !constraints.maxCharacters && !constraints.sentences) {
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
      return summarizeCapped(ai, resolved, constraints)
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
 * Strips what models wrap a summary in: reasoning blocks, a "TL;DR:" or
 * "Summary:" label, surrounding quotes or bold, and line breaks.
 *
 * @param raw - The model's answer.
 * @returns The bare summary text.
 */
export function cleanSummary(raw: string): string {
  let s = raw.replace(/<think(?:ing)?>[\s\S]*?<\/think(?:ing)?>/gi, '')
  s = s.replace(/\s+/g, ' ').trim()
  s = s.replace(/^(?:\*\*)?(?:tl;?\s?dr|summary)(?:\*\*)?\s*[:\-–—]\s*/i, '')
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
 * Summarize under hard caps: ask, keep whole sentences, re-ask up to
 * `constraints.maxAttempts` (default `3`) when it runs long, and never slice a
 * sentence to fit. Because bounded cap retries are implemented directly here,
 * callers do not need an outer retry wrapper around the provider.
 *
 * @param ai - The resolved AI provider.
 * @param input - The request (`input.focus` steers the model prompt directly).
 * @param constraints - Effective normalized constraints (`maxWords`, `maxCharacters`, `sentences`, `maxAttempts`).
 * @returns The summary, whether it met the caps, effective constraints, calls made, and summed usage.
 */
async function summarizeCapped(
  ai: AIProvider,
  input: SummarizeInput,
  constraints: SummarizeConstraints,
): Promise<SummarizeResult> {
  const wordCap = constraints.maxWords
  const charCap = constraints.maxCharacters
  const sentences = constraints.sentences ?? 1
  const attempts = constraints.maxAttempts ?? 3
  const shape = sentences === 1 ? 'one sentence' : `at most ${sentences} sentences`
  const system = [
    `Summarize the user's text in ${shape}${formatCapGuidance(wordCap, charCap)}, stating what the text does or says.`,
    input.focus ? `Focus on: ${input.focus}` : '',
    'Reply with the summary only: no preamble, no label, no quotes, no markdown.',
  ]
    .filter(Boolean)
    .join('\n')
  const retryCapClause = formatRetryCapClause(wordCap, charCap)
  const messages: ChatParams['messages'] = [{ role: 'user', content: input.text }]
  const candidates: Array<{ text: string; model?: string }> = []
  let usage: TokenUsage | undefined
  let lastModel: string | undefined = input.model?.trim() || undefined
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
    const attemptModel = r.model ?? (input.model?.trim() || undefined)
    if (attemptModel) lastModel = attemptModel
    const cleaned = cleanSummary(r.text)
    const kept = firstSentences(cleaned, sentences)
    if (kept) candidates.push({ text: kept, model: attemptModel })
    if (meetsCap(kept, wordCap, charCap)) {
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
    messages.push({ role: 'assistant', content: cleaned || '(no answer)' })
    const measured =
      wordCap && charCap
        ? `${countWords(kept)} words and ${countCharacters(kept)} characters`
        : charCap
          ? `${countCharacters(kept)} characters`
          : `${countWords(kept)} words`
    messages.push({
      role: 'user',
      content: kept
        ? `That is ${measured}. Rewrite it as ${shape}${retryCapClause}, ending with a full stop. Reply with the summary only.`
        : `Reply with the summary only, as ${shape}${retryCapClause}.`,
    })
  }
  // Every attempt ran long: check whether a shorter leading prefix of complete
  // sentences fits all active caps, else return the closest complete answer.
  for (const c of candidates) {
    for (let k = sentences - 1; k >= 1; k--) {
      const prefix = firstSentences(c.text, k)
      if (meetsCap(prefix, wordCap, charCap)) {
        const model = c.model ?? lastModel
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
  const shortest = [...candidates].sort((a, b) => {
    const scoreDiff =
      capOverflowScore(a.text, wordCap, charCap) - capOverflowScore(b.text, wordCap, charCap)
    if (scoreDiff !== 0) return scoreDiff
    const charDiff = countCharacters(a.text) - countCharacters(b.text)
    return charDiff !== 0 ? charDiff : countWords(a.text) - countWords(b.text)
  })[0]
  if (!shortest) {
    if (input.onCapFailure === 'empty') {
      return {
        summary: '',
        withinCap: false,
        attempts,
        constraints,
        ...(lastModel ? { model: lastModel } : {}),
        usage,
      }
    }
    throw new Error(
      t(
        'ai-summarization.error.noText',
        { attempts },
        { defaultValue: 'The AI provider returned no usable summary after {{attempts}} attempts.' },
      ),
    )
  }
  const shortestModel = shortest.model ?? lastModel
  return {
    summary: shortest.text,
    withinCap: false,
    attempts,
    constraints,
    ...(shortestModel ? { model: shortestModel } : {}),
    usage,
  }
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
