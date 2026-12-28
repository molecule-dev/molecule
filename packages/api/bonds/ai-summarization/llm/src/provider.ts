/**
 * Default (`llm`) AI summarization provider.
 *
 * Composes the swappable `ai` chat bond (`@molecule/api-ai`) with a summarizer
 * system prompt built from the requested format / length / focus. It has no
 * vendor of its own — whatever LLM the app bonds under `ai` powers it, so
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
import type {
  AISummarizationProvider,
  SummarizeConstraints,
  SummarizeInput,
  SummarizeResult,
} from '@molecule/api-ai-summarization'
import { t } from '@molecule/api-i18n'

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
  let text = ''
  let usage: TokenUsage | undefined
  let model: string | undefined
  for await (const event of ai.chat(params)) {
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
 * Composes the `ai` chat provider (`@molecule/api-ai`) — an AI provider MUST be
 * bonded first (`bond('ai', <provider>)`), or `summarize()` throws, unless
 * `config.aiProvider` supplies one directly (how a hosted handler injects its
 * own provider). The module-level `provider` is this factory with no config.
 *
 * @param config - Optional `ai` provider and default model.
 * @returns An `AISummarizationProvider` composed over the `ai` bond.
 */
export function createProvider(config: LlmSummarizationConfig = {}): AISummarizationProvider {
  return {
    name: 'llm',
    async summarize(input: SummarizeInput): Promise<SummarizeResult> {
      let ai: AIProvider | null
      if (config.aiProvider && typeof config.aiProvider === 'object') {
        ai = config.aiProvider
      } else {
        const named =
          input.provider ?? (typeof config.aiProvider === 'string' ? config.aiProvider : undefined)
        ai = named ? getAIProviderByName(named) : requireAIProvider()
      }
      if (!ai) {
        throw new Error(
          t(
            'ai-summarization.error.aiProviderMissing',
            {
              provider:
                input.provider ?? (typeof config.aiProvider === 'string' ? config.aiProvider : ''),
            },
            {
              defaultValue: 'AI provider "{{provider}}" is not bonded. Bond it before summarizing.',
            },
          ),
        )
      }

      const requestedModel = input.model?.trim() || config.model?.trim() || undefined
      const resolved = { ...input, model: requestedModel }
      const constraints = resolveEffectiveConstraints(resolved)
      if (!constraints.maxWords && !constraints.maxCharacters && !constraints.sentences) {
        const params: ChatParams = {
          messages: [{ role: 'user', content: resolved.text }],
          system: buildSystemPrompt(resolved),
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
          ...(effectiveModel ? { model: effectiveModel } : {}),
          usage,
        }
      }
      return summarizeCapped(ai, resolved, constraints)
    },
  }
}

/**
 * Default AI summarization provider.
 *
 * Composes the bonded `ai` chat provider (`@molecule/api-ai`) — an AI provider
 * MUST be bonded first (`bond('ai', <provider>)`), or `summarize()` throws. Bond
 * it with `bond('ai-summarization', provider)`; swap in a custom
 * `AISummarizationProvider` to replace it without touching call sites.
 */
export const provider: AISummarizationProvider = createProvider()

/** Words that never end a finished sentence — a summary ending on one was cut. */
const FUNCTION_WORDS = new Set(
  'a an the and or but nor of to in on at by for with from into onto as than that which who whose whom is are was were be been its their his her our your my each every this these those so if then'.split(
    ' ',
  ),
)

/**
 * Words in a string, the way a reader counts them.
 *
 * @param s - Any text.
 * @returns The number of whitespace-separated words.
 */
export function countWords(s: string): number {
  const t = s.trim()
  return t ? t.split(/\s+/).length : 0
}

/**
 * Characters in a string, counted as trimmed Unicode code points (so multibyte
 * UTF-8 text and surrogate-pair emoji each count as one character, not UTF-8
 * bytes or UTF-16 code units).
 *
 * @param s - Any text.
 * @returns The number of Unicode code points after trimming outer whitespace.
 */
export function countCharacters(s: string): number {
  const trimmed = s.trim()
  return trimmed ? Array.from(trimmed).length : 0
}

/**
 * Normalizes a positive finite numeric limit to an integer, or `undefined` when omitted/non-positive.
 *
 * @param value - Optional numeric limit.
 * @returns Positive integer limit, or `undefined`.
 */
function normalizePositiveInt(value: number | undefined): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? Math.floor(value)
    : undefined
}

/**
 * Resolves the effective soft and hard constraints for a summarize request.
 *
 * `maxLength` remains a soft word target hint. Setting any hard cap
 * (`maxWords`, `maxCharacters`, `sentences`, or `format: 'tldr'`) activates
 * capped mode with complete-sentence enforcement, defaulting `sentences` to `1`
 * and `maxAttempts` to `3` (minimum `1`).
 *
 * @param input - The summarize request (or its constraint fields).
 * @returns Effective normalized constraints.
 */
export function resolveEffectiveConstraints(
  input: Pick<
    SummarizeInput,
    'maxLength' | 'maxWords' | 'maxCharacters' | 'sentences' | 'attempts' | 'format'
  >,
): SummarizeConstraints {
  const maxLength = normalizePositiveInt(input.maxLength)
  const maxWords = normalizePositiveInt(input.maxWords)
  const maxCharacters = normalizePositiveInt(input.maxCharacters)
  const explicitSentences = normalizePositiveInt(input.sentences)
  const hasHardCap = Boolean(
    maxWords || maxCharacters || explicitSentences || input.format === 'tldr',
  )
  const sentences = hasHardCap ? (explicitSentences ?? 1) : undefined
  const maxAttempts = hasHardCap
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
 * Splits text into candidate sentence segments using `Intl.Segmenter` when
 * available (falling back to a punctuation regex otherwise), and rejoins
 * non-terminal abbreviations such as `e.g.` or `Dr.` with the following segment.
 *
 * @param s - Cleaned summary text.
 * @returns Trimmed sentence segments in order.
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
 * The first `n` complete sentences of a text. A trailing fragment with no
 * terminal punctuation is dropped, never kept or given a full stop.
 *
 * @param s - Cleaned summary text.
 * @param n - How many sentences to keep.
 * @returns Those sentences, or `''` when the text holds no complete sentence.
 */
export function firstSentences(s: string, n: number): string {
  if (!s.trim() || n <= 0) return ''
  const parts = segmentSentences(s)
  // Only the leading run of complete sentences counts: a fragment ends it.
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
 * Summarize under hard caps: ask, keep whole sentences, re-ask when it runs
 * long, and never slice a sentence to fit.
 *
 * @param ai - The resolved AI provider.
 * @param input - The request.
 * @param constraints - Effective normalized constraints for the request.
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
