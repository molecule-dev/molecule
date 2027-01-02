import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

import { beforeEach, describe, expect, it } from 'vitest'

import type { AIProvider, ChatParams } from '@molecule/api-ai'
import { setProvider as setAIProvider } from '@molecule/api-ai'
import {
  requireProvider as requireSummarizer,
  setProvider as setSummarizer,
} from '@molecule/api-ai-summarization'
import { configure, reset } from '@molecule/api-bond'

import {
  cleanSummary,
  countCharacters,
  countWords,
  createProvider,
  decorateSummarizer,
  firstSentences,
  meetsCap,
  provider,
  resolveEffectiveConstraints,
  withSummaryPolicy,
} from '../provider.js'
import {
  getLlmProviderConfig,
  inheritSummarizerIdentity,
  resolveSummarizerIdentity,
  SUMMARIZER_IDENTITY,
} from '../provider-config.js'

// ---------------------------------------------------------------------------
// Fake AI provider: records the params it received so we can assert the prompt.
// ---------------------------------------------------------------------------

/**
 * Builds a fake AIProvider that yields the given text chunks then a `done`
 * event, capturing the ChatParams it was called with.
 */
function makeFakeAI(
  chunks: string[],
  usage = { inputTokens: 10, outputTokens: 5 },
  providerMeta?: { model?: string },
) {
  const captured: { params?: ChatParams } = {}
  const ai: AIProvider = {
    name: 'fake',
    async *chat(params: ChatParams) {
      captured.params = params
      for (const content of chunks) {
        yield { type: 'text' as const, content }
      }
      yield { type: 'done' as const, usage, ...(providerMeta ? { provider: providerMeta } : {}) }
    },
  }
  return { ai, captured }
}

describe('ai-summarization-llm provider', () => {
  beforeEach(() => {
    reset()
    configure({ strict: false, verbose: false })
  })

  it('exposes the "llm" provider name', () => {
    expect(provider.name).toBe('llm')
  })

  it('collects text events and returns summary + usage', async () => {
    const { ai } = makeFakeAI(['Hello ', 'world.'], {
      inputTokens: 42,
      outputTokens: 7,
    })
    setAIProvider(ai)

    const result = await provider.summarize({ text: 'a long article' })

    expect(result.summary).toBe('Hello world.')
    expect(result.usage).toEqual({ inputTokens: 42, outputTokens: 7 })
  })

  it('trims the collected summary', async () => {
    const { ai } = makeFakeAI(['  spaced out  '])
    setAIProvider(ai)

    const result = await provider.summarize({ text: 'x' })
    expect(result.summary).toBe('spaced out')
  })

  it('reflects format, maxLength, and focus in the system prompt', async () => {
    const { ai, captured } = makeFakeAI(['ok'])
    setAIProvider(ai)

    await provider.summarize({
      text: 'a long article',
      format: 'bullets',
      maxLength: 40,
      focus: 'the risks',
    })

    const system = captured.params?.system ?? ''
    expect(system).toContain('bullet')
    expect(system).toContain('40')
    expect(system).toContain('the risks')
  })

  it('passes the model and text through to the AI provider', async () => {
    const { ai, captured } = makeFakeAI(['ok'])
    setAIProvider(ai)

    await provider.summarize({ text: 'source text', model: 'some-model' })

    expect(captured.params?.model).toBe('some-model')
    expect(captured.params?.stream).toBe(false)
    expect(captured.params?.messages).toEqual([{ role: 'user', content: 'source text' }])
  })

  it('propagates provider-reported done model and attempts in uncapped mode, falling back to requested model', async () => {
    const { ai: reportedAI } = makeFakeAI(
      ['Summary text.'],
      { inputTokens: 12, outputTokens: 4 },
      { model: 'actual-model-v2' },
    )
    setAIProvider(reportedAI)

    const withoutInputModel = await provider.summarize({ text: 'source' })
    expect(withoutInputModel).toMatchObject({
      summary: 'Summary text.',
      attempts: 1,
      model: 'actual-model-v2',
    })

    const withAliasModel = await provider.summarize({ text: 'source', model: 'requested-alias' })
    expect(withAliasModel).toMatchObject({
      summary: 'Summary text.',
      attempts: 1,
      model: 'actual-model-v2',
    })

    const { ai: silentAI } = makeFakeAI(['Fallback text.'])
    setAIProvider(silentAI)

    const fallback = await provider.summarize({ text: 'source', model: 'requested-model' })
    expect(fallback).toMatchObject({
      summary: 'Fallback text.',
      attempts: 1,
      model: 'requested-model',
    })
  })

  it('throws when no AI provider is bonded', async () => {
    await expect(provider.summarize({ text: 'x' })).rejects.toThrow(/AI provider/)
  })

  it('selects a named AI provider and throws a clear error when it is missing', async () => {
    const { ai: fastAI, captured } = makeFakeAI(['fast summary'])
    setAIProvider('fast', fastAI)

    const result = await provider.summarize({ text: 'x', provider: 'fast' })
    expect(result.summary).toBe('fast summary')
    expect(captured.params?.messages).toEqual([{ role: 'user', content: 'x' }])

    await expect(provider.summarize({ text: 'x', provider: 'nonexistent' })).rejects.toThrow(
      /nonexistent/,
    )
  })

  it('surfaces an AI error event as a thrown error', async () => {
    const errorAI: AIProvider = {
      name: 'fake-error',
      async *chat() {
        yield { type: 'error' as const, message: 'rate limited' }
      },
    }
    setAIProvider(errorAI)

    await expect(provider.summarize({ text: 'x' })).rejects.toThrow(/rate limited/)
  })

  describe('hard caps (maxWords / sentences)', () => {
    /** A fake AI that answers each call with the next scripted reply. */
    function scripted(replies: string[], providerMeta?: { model?: string }) {
      const calls: ChatParams[] = []
      const ai: AIProvider = {
        name: 'scripted',
        async *chat(params: ChatParams) {
          calls.push(structuredClone({ ...params, signal: undefined }))
          yield {
            type: 'text' as const,
            content: replies[Math.min(calls.length - 1, replies.length - 1)],
          }
          yield {
            type: 'done' as const,
            usage: { inputTokens: 1, outputTokens: 1 },
            ...(providerMeta ? { provider: providerMeta } : {}),
          }
        },
      }
      return { ai, calls }
    }
    const long = Array.from({ length: 40 }, (_, i) => `word${i}`).join(' ') + '.'

    it('accepts a compliant answer in one call, stripping labels and quotes', async () => {
      const { ai, calls } = scripted(['TL;DR: "The post explains how builds are logged."'])
      setAIProvider(ai)
      const r = await provider.summarize({ text: 'x', format: 'tldr', maxWords: 25 })
      expect(r).toMatchObject({
        summary: 'The post explains how builds are logged.',
        withinCap: true,
        attempts: 1,
      })
      expect(calls[0].temperature).toBeUndefined()
      expect(calls[0].maxTokens).toBeGreaterThanOrEqual(2048)
      expect(calls[0].system).toContain('about 18 words (never more than 25)')
    })

    it('keeps whole sentences only: the extra sentence and a trailing fragment are dropped', async () => {
      const { ai } = scripted(['It logs builds. It also pairs each session and'])
      setAIProvider(ai)
      const r = await provider.summarize({ text: 'x', maxWords: 25, sentences: 1 })
      expect(r.summary).toBe('It logs builds.')
    })

    it('asks again when the answer runs long, and never slices a sentence', async () => {
      const { ai, calls } = scripted([long, 'A short sentence that fits.'])
      setAIProvider(ai)
      const r = await provider.summarize({ text: 'x', format: 'tldr', maxWords: 25 })
      expect(r).toMatchObject({
        summary: 'A short sentence that fits.',
        withinCap: true,
        attempts: 2,
      })
      expect(calls[1].messages.at(-1)?.content).toMatch(/40 words/)
    })

    it('rejects an answer ending on a function word and retries', async () => {
      const { ai } = scripted([
        'It pairs each session with the.',
        'It pairs each session with its prompt.',
      ])
      setAIProvider(ai)
      const r = await provider.summarize({ text: 'x', format: 'tldr', maxWords: 25 })
      expect(r.summary).toBe('It pairs each session with its prompt.')
    })

    it('after every attempt runs long, returns the shortest complete sentence with withinCap false', async () => {
      const { ai } = scripted([long])
      setAIProvider(ai)
      const r = await provider.summarize({ text: 'x', format: 'tldr', maxWords: 25, attempts: 2 })
      expect(r).toMatchObject({ summary: long, withinCap: false, attempts: 2 })
    })

    it('an empty answer (hidden reasoning used the budget) retries, then throws', async () => {
      const { ai } = scripted(['<think>long reasoning</think>'])
      setAIProvider(ai)
      await expect(provider.summarize({ text: 'x', format: 'tldr', maxWords: 25 })).rejects.toThrow(
        /no usable summary/,
      )
    })

    it('returns an empty result instead of throwing when onCapFailure is empty', async () => {
      const { ai: emptyAI } = scripted(['<think>long reasoning</think>'], {
        model: 'actual-model-v2',
      })
      setAIProvider(emptyAI)
      const emptyResult = await provider.summarize({
        text: 'x',
        format: 'tldr',
        maxWords: 25,
        attempts: 2,
        onCapFailure: 'empty',
      })
      expect(emptyResult).toEqual({
        summary: '',
        withinCap: false,
        attempts: 2,
        constraints: { maxWords: 25, sentences: 1, maxAttempts: 2 },
        model: 'actual-model-v2',
        usage: { inputTokens: 2, outputTokens: 2 },
      })

      const { ai: fragmentAI } = scripted(['Truncated fragment without terminal punctuation'], {
        model: 'actual-model-v2',
      })
      setAIProvider(fragmentAI)
      const fragmentResult = await provider.summarize({
        text: 'x',
        format: 'tldr',
        maxWords: 25,
        attempts: 2,
        onCapFailure: 'empty',
      })
      expect(fragmentResult).toMatchObject({
        summary: '',
        withinCap: false,
        attempts: 2,
        model: 'actual-model-v2',
      })
    })

    it('propagates provider-reported done model in capped mode (compliant and over-cap)', async () => {
      const { ai: fitAI } = scripted(['Concise complete sentence.'], { model: 'actual-model-v2' })
      setAIProvider(fitAI)
      const fit = await provider.summarize({ text: 'x', format: 'tldr', maxWords: 25 })
      expect(fit).toMatchObject({
        summary: 'Concise complete sentence.',
        withinCap: true,
        attempts: 1,
        model: 'actual-model-v2',
      })

      const { ai: overAI } = scripted([long], { model: 'actual-model-v2' })
      setAIProvider(overAI)
      const over = await provider.summarize({
        text: 'x',
        format: 'tldr',
        maxWords: 25,
        attempts: 2,
      })
      expect(over).toMatchObject({
        summary: long,
        withinCap: false,
        attempts: 2,
        model: 'actual-model-v2',
      })
    })

    it('firstSentences preserves abbreviations and version numbers while dropping trailing fragments', () => {
      expect(firstSentences('Uses v1.2 for routing. Supports v2.0 too.', 1)).toBe(
        'Uses v1.2 for routing.',
      )
      expect(firstSentences('Shipped v1.2. Next release is v2.0.', 1)).toBe('Shipped v1.2.')
      expect(firstSentences('It works for e.g. blogs. Next sentence.', 1)).toBe(
        'It works for e.g. blogs.',
      )
      expect(firstSentences('It works for e.g. React apps. Next sentence.', 1)).toBe(
        'It works for e.g. React apps.',
      )
      expect(firstSentences('Dr. Smith shipped the fix. Tests passed.', 1)).toBe(
        'Dr. Smith shipped the fix.',
      )
      expect(firstSentences('Latency is 10 ms. Throughput is high.', 1)).toBe('Latency is 10 ms.')
      expect(firstSentences('Dr. Smith shipped without ending', 1)).toBe('')
      expect(firstSentences('First sentence. Dr. Smith cut off', 2)).toBe('First sentence.')
    })

    it('helpers: countWords, cleanSummary, firstSentences, meetsCap', () => {
      expect(countWords('  one two  three ')).toBe(3)
      expect(cleanSummary('**Summary:** Hello there.')).toBe('Hello there.')
      expect(
        cleanSummary(
          'It documents `useAsyncExtendedState`, a **React** _hook_ from [mlcl](https://x.dev).',
        ),
      ).toBe('It documents useAsyncExtendedState, a React hook from mlcl.')
      expect(cleanSummary('Keeps snake_case_names intact.')).toBe('Keeps snake_case_names intact.')
      expect(firstSentences('One. Two. Three', 2)).toBe('One. Two.')
      expect(firstSentences('no ending here', 1)).toBe('')
      expect(meetsCap('It works for e.g. blogs.', 25)).toBe(true)
      expect(meetsCap('It stops at the', 25)).toBe(false)

      // Common non-Latin terminal punctuation (built via code points for encoding safety).
      const cjkStop = String.fromCodePoint(0x3002)
      const fullwidthBang = String.fromCodePoint(0xff01)
      const devanagariDanda = String.fromCodePoint(0x0964)
      const arabicQuestion = String.fromCodePoint(0x061f)
      expect(firstSentences(`Summary one${cjkStop} Summary two${cjkStop}`, 1)).toBe(
        `Summary one${cjkStop}`,
      )
      expect(meetsCap(`Summary one${cjkStop}`, 10)).toBe(true)
      expect(meetsCap(`Alert${fullwidthBang}`, 10)).toBe(true)
      expect(meetsCap(`Line${devanagariDanda}`, 10)).toBe(true)
      expect(meetsCap(`Query${arabicQuestion}`, 10)).toBe(true)
    })

    it('enforces hard maxCharacters on long single sentences without slicing mid-sentence', async () => {
      // Only 8 words, so maxWords would pass, yet 104 characters exceeds maxCharacters: 65.
      const verboseSentence =
        'Supercalifragilistic architectural documentation describes asynchronous configuration pipelines thoroughly.'
      const conciseSentence = 'Docs cover async config pipelines cleanly.'
      const { ai, calls } = scripted([verboseSentence, conciseSentence], {
        model: 'docs-summarizer-v1',
      })
      setAIProvider(ai)

      const res = await provider.summarize({
        text: 'Long technical reference section explaining asynchronous configuration pipelines.',
        maxCharacters: 65,
      })
      expect(res).toMatchObject({
        summary: conciseSentence,
        withinCap: true,
        attempts: 2,
        model: 'docs-summarizer-v1',
        constraints: { maxCharacters: 65, sentences: 1, maxAttempts: 3 },
      })
      expect(countCharacters(res.summary)).toBeLessThanOrEqual(65)
      expect(calls[0].system).toContain('never more than 65 characters')
      expect(calls[1].messages.at(-1)?.content).toContain(
        `${countCharacters(verboseSentence)} characters`,
      )
      expect(calls[1].messages.at(-1)?.content).toContain('at most 65 characters')

      // When every attempt exceeds maxCharacters, retries stop at attempts and return
      // the shortest complete sentence with withinCap: false (never sliced mid-sentence).
      const shorterOver =
        'Documentation explains asynchronous configuration pipeline setup in full detail.'
      const { ai: overAI, calls: overCalls } = scripted([verboseSentence, shorterOver], {
        model: 'docs-summarizer-v1',
      })
      setAIProvider(overAI)
      const over = await provider.summarize({
        text: 'Long technical reference section.',
        maxCharacters: 40,
        attempts: 2,
      })
      expect(overCalls).toHaveLength(2)
      expect(over).toMatchObject({
        summary: shorterOver,
        withinCap: false,
        attempts: 2,
        constraints: { maxCharacters: 40, sentences: 1, maxAttempts: 2 },
        usage: { inputTokens: 2, outputTokens: 2 },
      })
    })

    it('counts multibyte UTF-8 text and emoji as Unicode code points rather than bytes or UTF-16 units', async () => {
      // Built from code points for encoding safety:
      // accented Latin ("Cafe resume.") + emoji (rocket U+1F680) + CJK stop (U+3002).
      const eAcute = String.fromCodePoint(0x00e9)
      const rocket = String.fromCodePoint(0x1f680)
      const cjkStop = String.fromCodePoint(0x3002)
      const cjkSummary = String.fromCodePoint(0x88fd, 0x54c1, 0x306e, 0x6982, 0x8981) + cjkStop // 6 chars, 18 UTF-8 bytes
      const emojiSentence = `Caf${eAcute} ships ${rocket} fast.` // 18 code points, 19 UTF-16 code units, 22 UTF-8 bytes

      expect(countCharacters(cjkSummary)).toBe(6)
      expect(Buffer.byteLength(cjkSummary, 'utf8')).toBe(18)
      expect(meetsCap(cjkSummary, undefined, 6)).toBe(true)
      expect(meetsCap(cjkSummary, undefined, 5)).toBe(false)

      expect(countCharacters(emojiSentence)).toBe(18)
      expect(emojiSentence.length).toBe(19)
      expect(Buffer.byteLength(emojiSentence, 'utf8')).toBe(22)
      expect(meetsCap(emojiSentence, 5, 18)).toBe(true)
      expect(meetsCap(emojiSentence, 5, 17)).toBe(false)

      const { ai } = scripted([emojiSentence])
      setAIProvider(ai)
      const res = await provider.summarize({
        text: 'Multilingual product launch note.',
        maxCharacters: 18,
      })
      expect(res).toMatchObject({
        summary: emojiSentence,
        withinCap: true,
        attempts: 1,
      })
    })

    it('enforces combined maxWords, maxCharacters, and sentences caps with prefix fallback', async () => {
      // Two sentences: together 9 words / 57 chars (exceeds maxCharacters: 40),
      // while the first complete sentence alone is 4 words / 26 chars (fits both caps).
      const twoSentences = 'Fast ceramic burr grinder. Quiet motor suits morning use.'
      const { ai, calls } = scripted([twoSentences, twoSentences], {
        model: 'catalog-v1',
      })
      setAIProvider(ai)

      const res = await provider.summarize({
        text: 'Product specs for a compact electric coffee grinder with ceramic burrs.',
        maxWords: 12,
        maxCharacters: 40,
        sentences: 2,
        attempts: 2,
      })
      expect(calls).toHaveLength(2)
      expect(calls[0].system).toContain('never more than 12')
      expect(calls[0].system).toContain('never more than 40 characters')
      expect(calls[1].messages.at(-1)?.content).toMatch(/9 words and 57 characters/)
      expect(res).toMatchObject({
        summary: 'Fast ceramic burr grinder.',
        withinCap: true,
        attempts: 2,
        constraints: { maxWords: 12, maxCharacters: 40, sentences: 2, maxAttempts: 2 },
      })

      expect(
        resolveEffectiveConstraints({
          maxLength: 50,
          maxWords: 20,
          maxCharacters: 120,
          attempts: 4,
        }),
      ).toEqual({
        maxLength: 50,
        maxWords: 20,
        maxCharacters: 120,
        sentences: 1,
        maxAttempts: 4,
      })
    })

    it('propagates provider errors cleanly during capped maxCharacters retries', async () => {
      let attempt = 0
      const flakyAI: AIProvider = {
        name: 'flaky',
        async *chat() {
          attempt += 1
          if (attempt === 1) {
            yield {
              type: 'text' as const,
              content:
                'An overly verbose first attempt that definitely exceeds the character ceiling.',
            }
            yield { type: 'done' as const, usage: { inputTokens: 4, outputTokens: 6 } }
            return
          }
          yield { type: 'error' as const, message: 'upstream timeout' }
        },
      }
      setAIProvider(flakyAI)

      await expect(
        provider.summarize({
          text: 'Documentation section.',
          maxCharacters: 40,
          attempts: 3,
        }),
      ).rejects.toThrow(/upstream timeout/)
      expect(attempt).toBe(2)
    })
  })

  it('can be bonded and resolved through the summarization core requireProvider', async () => {
    const { ai } = makeFakeAI(['bonded summary'])
    setAIProvider(ai)
    setSummarizer(provider)

    const result = await requireSummarizer().summarize({ text: 'x' })
    expect(result.summary).toBe('bonded summary')
  })

  it('createProvider injects an ai provider and a default model without bonding', async () => {
    const captured: { params?: ChatParams } = {}
    const injected: AIProvider = {
      name: 'injected',
      async *chat(params: ChatParams) {
        captured.params = params
        yield { type: 'text' as const, content: 'injected summary.' }
        yield { type: 'done' as const, usage: { inputTokens: 3, outputTokens: 2 } }
      },
    }
    const instance = createProvider({ aiProvider: injected, model: 'summarizer-model' })

    const result = await instance.summarize({ text: 'x' })
    expect(result.summary).toBe('injected summary.')
    expect(captured.params?.model).toBe('summarizer-model')
  })

  it('respects AbortSignal before the first attempt and between capped retries', async () => {
    const preAborted = new AbortController()
    preAborted.abort()
    let calls = 0
    const ai: AIProvider = {
      name: 'abort-check',
      async *chat() {
        calls += 1
        yield { type: 'text' as const, content: 'One two three four five six seven.' }
        yield { type: 'done' as const, usage: { inputTokens: 2, outputTokens: 2 } }
      },
    }
    const instance = createProvider({ aiProvider: ai })
    await expect(
      instance.summarize({ text: 'x', maxWords: 4, attempts: 3, signal: preAborted.signal }),
    ).rejects.toThrow()
    expect(calls).toBe(0)

    const midController = new AbortController()
    const midAi: AIProvider = {
      name: 'mid-abort',
      async *chat() {
        calls += 1
        yield {
          type: 'text' as const,
          content: 'This first attempt exceeds the four word cap intentionally.',
        }
        yield { type: 'done' as const, usage: { inputTokens: 3, outputTokens: 3 } }
        midController.abort()
      },
    }
    const midInstance = createProvider({ aiProvider: midAi })
    await expect(
      midInstance.summarize({ text: 'x', maxWords: 4, attempts: 3, signal: midController.signal }),
    ).rejects.toThrow()
    expect(calls).toBe(1)
  })

  it('attaches only reusable system prompt provenance on compliant summaries (never raw source text or retry history)', async () => {
    let calls = 0
    const ai: AIProvider = {
      name: 'prov',
      async *chat() {
        calls += 1
        yield {
          type: 'text' as const,
          content:
            calls === 1
              ? 'First attempt is intentionally too long to pass the four word limit.'
              : 'Short valid summary.',
        }
        yield { type: 'done' as const, usage: { inputTokens: 4, outputTokens: 4 } }
      },
    }
    const instance = createProvider({ aiProvider: ai })
    const rawSource = 'PRIVATE_USER_BODY_TEXT_12345'
    const res = await instance.summarize({
      text: rawSource,
      format: 'tldr',
      maxWords: 4,
      attempts: 2,
    })
    expect(res.withinCap).toBe(true)
    expect(res.prompt).toContain('Summarize the user')
    expect(res.prompt).not.toContain(rawSource)
    expect(res.prompt).not.toContain('First attempt is intentionally')
  })

  it('enforces validateSummary across retries, never returns rejected content as accepted, and preserves valid grammatical endings', async () => {
    // Valid grammatical endings such as "...when you can." survive default cap checks.
    const grammaticalEnding =
      'Support the project with a subscription or premium license when you can.'
    const { ai: validEndAi } = makeFakeAI([grammaticalEnding], undefined, {
      model: 'grammatical-v1',
    })
    const validEndProvider = createProvider({ aiProvider: validEndAi })
    const validEndRes = await validEndProvider.summarize({
      text: 'Long support note explaining licensing options.',
      format: 'tldr',
      maxWords: 25,
      maxCharacters: 160,
    })
    expect(validEndRes).toMatchObject({
      summary: grammaticalEnding,
      withinCap: true,
      attempts: 1,
      model: 'grammatical-v1',
    })

    // Custom validateSummary triggers retry with feedback and succeeds on a valid candidate.
    const calls: ChatParams[] = []
    const replies = ['TBD summary placeholder.', 'Explains quorum log replication across zones.']
    let idx = 0
    const retryAi: AIProvider = {
      name: 'retry-validate',
      async *chat(params) {
        calls.push(structuredClone({ ...params, signal: undefined }))
        const content = replies[Math.min(idx++, replies.length - 1)]!
        yield { type: 'text' as const, content }
        yield {
          type: 'done' as const,
          usage: { inputTokens: 10, outputTokens: 5 },
          provider: { model: 'validator-v1' },
        }
      },
    }
    const validatedProvider = createProvider({
      aiProvider: retryAi,
      maxAttempts: 4,
      validateSummary: (s) => (!s.includes('TBD') ? true : 'Do not include TBD placeholders.'),
    })
    const recovered = await validatedProvider.summarize({
      text: 'Distributed log replication notes.',
      format: 'tldr',
      maxWords: 20,
    })
    expect(recovered).toMatchObject({
      summary: 'Explains quorum log replication across zones.',
      withinCap: true,
      attempts: 2,
      model: 'validator-v1',
    })
    expect(calls[1]?.messages.at(-1)?.content).toContain('Do not include TBD placeholders.')

    // Exhausted validator rejections NEVER return rejected content as accepted (withinCap: true)
    // and never leak rejected text under onCapFailure: 'empty'.
    let rejectCalls = 0
    const alwaysBadAi: AIProvider = {
      name: 'always-bad',
      async *chat() {
        rejectCalls += 1
        yield { type: 'text' as const, content: 'TBD placeholder every time.' }
        yield {
          type: 'done' as const,
          usage: { inputTokens: 5, outputTokens: 4 },
          provider: { model: 'bad-v1' },
        }
      },
    }
    const strictRejectProvider = createProvider({
      aiProvider: alwaysBadAi,
      maxAttempts: 2,
      validateSummary: (s) => (!s.includes('TBD') ? true : 'No placeholders allowed.'),
    })
    const emptyRejected = await strictRejectProvider.summarize({
      text: 'Long section.',
      format: 'tldr',
      maxWords: 20,
      onCapFailure: 'empty',
    })
    expect(rejectCalls).toBe(2)
    expect(emptyRejected).toMatchObject({
      summary: '',
      withinCap: false,
      attempts: 2,
      rejectionReason: 'invalid-output',
      validationError: 'No placeholders allowed.',
    })
    await expect(
      strictRejectProvider.summarize({
        text: 'Long section.',
        format: 'tldr',
        maxWords: 20,
        onCapFailure: 'throw',
      }),
    ).rejects.toThrow(/No placeholders allowed/)
  })

  it('preserves LLM provider config and identity through decorateSummarizer, withSummaryPolicy, inheritSummarizerIdentity, symbol, and prototype', async () => {
    const { ai } = makeFakeAI(['Concise summary.'], undefined, { model: 'gpt-test-1' })
    const base = createProvider({ aiProvider: ai, model: 'gpt-test-1' })

    const transparent = decorateSummarizer(base, { name: 'patient-llm', maxAttempts: 5 })
    expect(getLlmProviderConfig(transparent)).toMatchObject({
      aiProvider: ai,
      model: 'gpt-test-1',
      maxAttempts: 5,
    })

    const withPolicy = withSummaryPolicy(transparent, {
      id: 'strict-v2',
      validate: (s) => !s.includes('FORBIDDEN'),
    })
    expect(resolveSummarizerIdentity(withPolicy)).toMatchObject({
      model: 'gpt-test-1',
      policyId: 'strict-v2',
      maxAttempts: 5,
    })
    expect(getLlmProviderConfig(withPolicy)?.aiProvider).toBe(ai)

    const manualLinked = inheritSummarizerIdentity(
      {
        name: 'manual-wrapper',
        summarize: (input) => base.summarize(input),
      },
      base,
    )
    expect(getLlmProviderConfig(manualLinked)?.aiProvider).toBe(ai)
    expect(getLlmProviderConfig(manualLinked)?.model).toBe('gpt-test-1')

    const symbolLinked = {
      name: 'symbol-wrapper',
      [SUMMARIZER_IDENTITY]: { wrapped: base },
      summarize: (input: Parameters<typeof base.summarize>[0]) => base.summarize(input),
    }
    expect(getLlmProviderConfig(symbolLinked)?.aiProvider).toBe(ai)

    const protoLinked = Object.assign(Object.create(base), {
      summarize: (input: Parameters<typeof base.summarize>[0]) => base.summarize(input),
    })
    expect(getLlmProviderConfig(protoLinked)?.aiProvider).toBe(ai)

    // Wrapping a custom non-LLM provider with withSummaryPolicy retries and rejects invalid outputs.
    let customCalls = 0
    const customProvider = {
      name: 'custom-summarizer',
      async summarize() {
        customCalls += 1
        return {
          summary: customCalls === 1 ? 'FORBIDDEN draft.' : 'Clean accepted summary.',
          withinCap: true,
          model: 'custom-m1',
        }
      },
    }
    const guardedCustom = withSummaryPolicy(customProvider, {
      id: 'custom-policy',
      maxAttempts: 3,
      validate: (s) => (!s.includes('FORBIDDEN') ? true : 'Remove FORBIDDEN marker.'),
    })
    const okCustom = await guardedCustom.summarize({ text: 'Source text.', format: 'tldr' })
    expect(customCalls).toBe(2)
    expect(okCustom).toMatchObject({
      summary: 'Clean accepted summary.',
      withinCap: true,
      attempts: 2,
    })
  })

  it('selects complete sentences before validating caps, rejects intentionally malformed outputs without slicing, and keeps docs em-dash free', async () => {
    // 1. Multi-sentence model output: built-in firstSentences() picks complete first sentence before cap check.
    let callIdx = 0
    const replies = [
      'Incomplete fragment without terminal punctuation',
      'TL;DR: Nodes replicate logs across zones. Extra sentence that would exceed the cap if kept.',
    ]
    const ai: AIProvider = {
      name: 'sentence-select-ai',
      async *chat() {
        const text = replies[Math.min(callIdx++, replies.length - 1)]!
        yield { type: 'text', content: text }
        yield {
          type: 'done',
          usage: { inputTokens: 15, outputTokens: 10 },
          provider: { model: 'sentence-model-v1' },
        }
      },
    }
    const summarizer = createProvider({ aiProvider: ai, maxAttempts: 3 })
    const ok = await summarizer.summarize({
      text: 'Long distributed systems section explaining write-ahead log replication.',
      format: 'tldr',
      maxWords: 8,
      maxCharacters: 60,
      sentences: 1,
    })
    expect(callIdx).toBe(2)
    expect(ok).toMatchObject({
      summary: 'Nodes replicate logs across zones.',
      withinCap: true,
      attempts: 2,
      model: 'sentence-model-v1',
    })

    // 2. Consistently malformed outputs exhaust retries and return empty onCapFailure: 'empty' without slicing.
    const malformedAi: AIProvider = {
      name: 'malformed-ai',
      async *chat() {
        yield { type: 'text', content: 'Trailing fragment with no terminal stop' }
        yield { type: 'done', usage: { inputTokens: 10, outputTokens: 6 } }
      },
    }
    const malformedSummarizer = createProvider({ aiProvider: malformedAi, maxAttempts: 2 })
    const rejected = await malformedSummarizer.summarize({
      text: 'Source text.',
      format: 'tldr',
      maxWords: 12,
      maxCharacters: 80,
      sentences: 1,
      onCapFailure: 'empty',
    })
    expect(rejected.summary).toBe('')
    expect(rejected.withinCap).toBe(false)
    expect(rejected.attempts).toBe(2)

    // 3. Top-level JSDoc documents complete-sentence selection + cache composition with zero literal em-dashes.
    const srcDir = join(dirname(__filename), '..')
    for (const file of ['index.ts', 'provider.ts']) {
      const src = readFileSync(join(srcDir, file), 'utf8')
      expect(src, file).not.toContain('\u2014')
    }
    const indexSrc = readFileSync(join(srcDir, 'index.ts'), 'utf8')
    expect(indexSrc.slice(0, 2000)).toContain('firstSentences')
    expect(indexSrc.slice(0, 2000)).toContain('createFileSummaryCache')
  })

  it('Wave 33: enforces capped defaults (1 complete sentence, 3 attempts), cleans markdown/think blocks, and distinguishes system prompt from provenance metadata', async () => {
    const capturedSystems: string[] = []
    let calls = 0
    const replies = [
      '<think>internal reasoning</think>\n**TL;DR:** This first attempt intentionally contains far too many words to satisfy a ten word hard cap for testing.',
      '"Summary: This second attempt also contains way too many words to pass our very small ten word ceiling today."',
      '**TL;DR:** Replicates `WAL` logs cleanly across [three zones](https://example.dev). Ignored second sentence.',
    ]
    const ai: AIProvider = {
      name: 'wave33-defaults-ai',
      async *chat(params) {
        if (params.system) capturedSystems.push(params.system)
        const text = replies[Math.min(calls++, replies.length - 1)]!
        yield { type: 'text', content: text }
        yield {
          type: 'done',
          usage: { inputTokens: 12, outputTokens: 8 },
          provider: { model: 'wave33-model' },
        }
      },
    }

    // Omit `sentences` and `attempts` / `maxAttempts`: capped defaults are 1 complete sentence and 3 attempts.
    const summarizer = createProvider({ aiProvider: ai })
    const res = await summarizer.summarize({
      text: 'Distributed storage nodes replicate write-ahead logs across three availability zones.',
      maxWords: 10,
      maxCharacters: 80,
      focus: 'replication durability',
    })
    expect(calls).toBe(3)
    expect(res.attempts).toBe(3)
    expect(res.withinCap).toBe(true)
    expect(res.constraints).toMatchObject({
      sentences: 1,
      maxAttempts: 3,
      maxWords: 10,
      maxCharacters: 80,
    })
    expect(res.summary).toBe('Replicates WAL logs cleanly across three zones.')
    // Provider constructs system instructions from caps + input.focus (not caller provenance prompt labels).
    expect(capturedSystems[0]).toContain('one sentence')
    expect(capturedSystems[0]).toContain('Focus on: replication durability')
    expect(res.prompt).toBe(capturedSystems[0])
  })

  it('Wave 35 C3: asserts exact transport contract with distinct sentinels across uncapped, capped, and retry requests and verifies first-read JSDoc', async () => {
    const SOURCE_TEXT_SENTINEL = 'SOURCE_TEXT_SENTINEL_991: WAL segments flush before quorum ack.'
    const FOCUS_SENTINEL = 'FOCUS_SENTINEL_442: durability guarantees'

    // 1. Uncapped request: input.text -> params.messages[0], input.focus -> params.system,
    //    result.prompt === params.system.
    const uncappedCalls: ChatParams[] = []
    const uncappedAi: AIProvider = {
      name: 'transport-uncapped-ai',
      async *chat(params) {
        uncappedCalls.push(structuredClone({ ...params, signal: undefined }))
        yield {
          type: 'text' as const,
          content: 'Flushes WAL segments before acknowledging quorum writes.',
        }
        yield {
          type: 'done' as const,
          usage: { inputTokens: 14, outputTokens: 9 },
          provider: { model: 'transport-model-v1' },
        }
      },
    }
    const uncappedProvider = createProvider({ aiProvider: uncappedAi })
    const uncappedRes = await uncappedProvider.summarize({
      text: SOURCE_TEXT_SENTINEL,
      focus: FOCUS_SENTINEL,
      format: 'paragraph',
    })

    expect(uncappedCalls).toHaveLength(1)
    expect(uncappedCalls[0]!.messages).toEqual([{ role: 'user', content: SOURCE_TEXT_SENTINEL }])
    expect(uncappedCalls[0]!.messages[0]!.content).not.toContain(FOCUS_SENTINEL)
    expect(uncappedCalls[0]!.system).toContain(`Focus on: ${FOCUS_SENTINEL}`)
    expect(uncappedCalls[0]!.system).not.toContain(SOURCE_TEXT_SENTINEL)
    expect(uncappedRes.prompt).toBe(uncappedCalls[0]!.system)

    // 2. Capped request with cap-overflow retry AND validator-rejection retry:
    //    - Attempt 1: params.messages has only [user: SOURCE_TEXT_SENTINEL]; params.system has FOCUS_SENTINEL.
    //    - Attempt 2 (cap retry) & Attempt 3 (validator retry): retry feedback appended as assistant/user messages,
    //      params.system stays identical, and result.prompt returns the provider's generated system instructions.
    const cappedCalls: ChatParams[] = []
    const replies = [
      'This first candidate intentionally exceeds the eight word hard cap by a wide margin today.',
      'FORBIDDEN_TOKEN flushes WAL segments before ack.',
      'WAL segments flush before quorum write acknowledgment.',
    ]
    let replyIdx = 0
    const cappedAi: AIProvider = {
      name: 'transport-capped-ai',
      async *chat(params) {
        cappedCalls.push(structuredClone({ ...params, signal: undefined }))
        const content = replies[Math.min(replyIdx++, replies.length - 1)]!
        yield { type: 'text' as const, content }
        yield {
          type: 'done' as const,
          usage: { inputTokens: 15, outputTokens: 8 },
          provider: { model: 'transport-model-v2' },
        }
      },
    }
    const cappedProvider = createProvider({
      aiProvider: cappedAi,
      maxAttempts: 4,
      validateSummary: (s) => (!s.includes('FORBIDDEN_TOKEN') ? true : 'Remove FORBIDDEN_TOKEN.'),
    })
    const cappedRes = await cappedProvider.summarize({
      text: SOURCE_TEXT_SENTINEL,
      focus: FOCUS_SENTINEL,
      format: 'tldr',
      maxWords: 8,
      maxCharacters: 80,
    })

    expect(cappedCalls).toHaveLength(3)
    expect(cappedRes).toMatchObject({
      summary: 'WAL segments flush before quorum write acknowledgment.',
      withinCap: true,
      attempts: 3,
      model: 'transport-model-v2',
    })

    // Attempt 1 transport shape
    expect(cappedCalls[0]!.messages).toEqual([{ role: 'user', content: SOURCE_TEXT_SENTINEL }])
    expect(cappedCalls[0]!.system).toContain(`Focus on: ${FOCUS_SENTINEL}`)
    expect(cappedCalls[0]!.system).not.toContain(SOURCE_TEXT_SENTINEL)

    // Attempt 2 (cap-overflow retry feedback in additional conversation messages)
    expect(cappedCalls[1]!.system).toBe(cappedCalls[0]!.system)
    expect(cappedCalls[1]!.messages).toHaveLength(3)
    expect(cappedCalls[1]!.messages[0]).toEqual({ role: 'user', content: SOURCE_TEXT_SENTINEL })
    expect(cappedCalls[1]!.messages[1]).toEqual({ role: 'assistant', content: replies[0] })
    expect(cappedCalls[1]!.messages[2]!.role).toBe('user')
    expect(cappedCalls[1]!.messages[2]!.content).toContain('at most 8 words')

    // Attempt 3 (validator retry feedback in additional conversation messages)
    expect(cappedCalls[2]!.system).toBe(cappedCalls[0]!.system)
    expect(cappedCalls[2]!.messages).toHaveLength(5)
    expect(cappedCalls[2]!.messages[3]).toEqual({ role: 'assistant', content: replies[1] })
    expect(cappedCalls[2]!.messages[4]!.role).toBe('user')
    expect(cappedCalls[2]!.messages[4]!.content).toContain('Remove FORBIDDEN_TOKEN.')

    // result.prompt equals the provider-generated system instructions (never source text or retry transcript)
    expect(cappedRes.prompt).toBe(cappedCalls[0]!.system)
    expect(cappedRes.prompt).not.toContain(SOURCE_TEXT_SENTINEL)
    expect(cappedRes.prompt).not.toContain('Remove FORBIDDEN_TOKEN.')

    // 3. Verify module JSDoc in index.ts includes the sentinel Quick Start and explicit transport topic.
    const srcDir = join(dirname(__filename), '..')
    const indexSrc = readFileSync(join(srcDir, 'index.ts'), 'utf8')
    expect(indexSrc).not.toContain('\u2014')
    expect(indexSrc).toContain('### Transport and Cache Contract')
    expect(indexSrc).toContain('input.text')
    expect(indexSrc).toContain('input.focus')
    expect(indexSrc).toContain('options.prompt')
    expect(indexSrc).toContain('result.prompt')
    expect(indexSrc).toContain('params.messages')
    expect(indexSrc).toContain('params.system')
    expect(indexSrc).toContain('SOURCE_TEXT_SENTINEL')
    expect(indexSrc).toContain('FOCUS_SENTINEL')
    expect(indexSrc).toContain('PROVENANCE_PROMPT_SENTINEL')
  })

  it('W37-08: returns summary: "" on over-cap onCapFailure: empty while preserving best-effort shortest sentence and chained identity/method propagation', async () => {
    const overCapSentence =
      'One two three four five six seven eight nine ten eleven twelve thirteen.'
    const overCapAi: AIProvider = {
      name: 'overcap-vendor',
      async *chat() {
        yield { type: 'text' as const, content: overCapSentence }
        yield {
          type: 'done' as const,
          usage: { inputTokens: 6, outputTokens: 5 },
          provider: { model: 'overcap-model-v1' },
        }
      },
    }
    const summarizer = createProvider({ aiProvider: overCapAi })

    // 1. onCapFailure: 'empty' MUST return summary: '' instead of leaking over-cap shortest.text.
    const emptyOnCap = await summarizer.summarize({
      text: 'Long section body.',
      format: 'tldr',
      maxWords: 5,
      attempts: 2,
      onCapFailure: 'empty',
    })
    expect(emptyOnCap).toEqual({
      summary: '',
      withinCap: false,
      attempts: 2,
      constraints: { maxWords: 5, sentences: 1, maxAttempts: 2 },
      model: 'overcap-model-v1',
      usage: { inputTokens: 12, outputTokens: 10 },
    })

    // 2. Default best-effort (onCapFailure omitted) continues returning shortest complete sentence with withinCap: false.
    const bestEffort = await summarizer.summarize({
      text: 'Long section body.',
      format: 'tldr',
      maxWords: 5,
      attempts: 2,
    })
    expect(bestEffort).toMatchObject({
      summary: overCapSentence,
      withinCap: false,
      attempts: 2,
      model: 'overcap-model-v1',
    })

    // 3. Single and chained decorateSummarizer / withSummaryPolicy / inheritSummarizerIdentity preserve SUMMARIZER_IDENTITY and propagate method.
    const extractiveBase = {
      name: 'extractive-base',
      async summarize() {
        return {
          summary: 'Extracted concise sentence.',
          withinCap: true,
          model: 'extract-v1',
          prompt: 'extractive-v1',
          method: 'extractive' as const,
        }
      },
    }
    const layer1 = decorateSummarizer(extractiveBase, { name: 'layer-1', maxAttempts: 3 })
    const layer2 = withSummaryPolicy(layer1, { id: 'pol-1', validate: (s) => s.endsWith('.') })
    const layer3 = inheritSummarizerIdentity(
      { name: 'layer-3', summarize: (req) => layer2.summarize(req) },
      layer2,
    )
    expect(Reflect.get(layer1, SUMMARIZER_IDENTITY)).toBeDefined()
    expect(Reflect.get(layer2, SUMMARIZER_IDENTITY)).toBeDefined()
    expect(Reflect.get(layer3, SUMMARIZER_IDENTITY)).toBeDefined()
    expect(resolveSummarizerIdentity(layer3)).toMatchObject({
      rootProvider: extractiveBase,
      policyId: 'pol-1',
      maxAttempts: 3,
    })
    const methodRes = await layer3.summarize({
      text: 'Source prose.',
      format: 'tldr',
      maxWords: 10,
    })
    expect(methodRes).toMatchObject({
      summary: 'Extracted concise sentence.',
      withinCap: true,
      method: 'extractive',
    })
  })

  it('never attributes attempt 1 model-less text or prefix to attempt 2 model on fallback', async () => {
    // Case 1: sentences: 2 prefix fallback (attempt 1 model-less 2-sentence over-cap + attempt 2 modeled fragment).
    let prefixCall = 0
    const prefixAi: AIProvider = {
      name: 'mixed-model-prefix-ai',
      async *chat() {
        prefixCall += 1
        if (prefixCall === 1) {
          yield {
            type: 'text' as const,
            content:
              'Short first sentence. Second sentence pushes the combined reply well beyond the strict word ceiling.',
          }
          // Intentionally omit provider.model on attempt 1!
          yield { type: 'done' as const, usage: { inputTokens: 10, outputTokens: 12 } }
          return
        }
        yield { type: 'text' as const, content: 'Unusable trailing fragment without punctuation' }
        yield {
          type: 'done' as const,
          usage: { inputTokens: 10, outputTokens: 6 },
          provider: { model: 'attempt-2-model' },
        }
      },
    }
    const prefixRes = await createProvider({ aiProvider: prefixAi }).summarize({
      text: 'Long source article body.',
      sentences: 2,
      maxWords: 5,
      attempts: 2,
    })
    expect(prefixRes.summary).toBe('Short first sentence.')
    expect(prefixRes.withinCap).toBe(true)
    expect(prefixRes.model).toBeUndefined()

    // Case 2: sentences: 1 shortest over-cap fallback (attempt 1 model-less over-cap + attempt 2 modeled fragment).
    let shortestCall = 0
    const shortestAi: AIProvider = {
      name: 'mixed-model-shortest-ai',
      async *chat() {
        shortestCall += 1
        if (shortestCall === 1) {
          yield {
            type: 'text' as const,
            content: 'This attempt one sentence exceeds the four word ceiling.',
          }
          yield { type: 'done' as const, usage: { inputTokens: 8, outputTokens: 9 } }
          return
        }
        yield { type: 'text' as const, content: 'Incomplete fragment without stop' }
        yield {
          type: 'done' as const,
          usage: { inputTokens: 8, outputTokens: 5 },
          provider: { model: 'attempt-2-model' },
        }
      },
    }
    const shortestRes = await createProvider({ aiProvider: shortestAi }).summarize({
      text: 'Long source article body.',
      format: 'tldr',
      maxWords: 4,
      attempts: 2,
    })
    expect(shortestRes.summary).toBe('This attempt one sentence exceeds the four word ceiling.')
    expect(shortestRes.withinCap).toBe(false)
    expect(shortestRes.model).toBeUndefined()
  })

  it('preserves cache identity across depth-20 chained transparent wrappers and keeps peerDependencies aligned with core minor floor', async () => {
    const { readFileSync } = await import('node:fs')
    const { dirname, resolve } = await import('node:path')
    const { fileURLToPath } = await import('node:url')
    const pkgJson = JSON.parse(
      readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), '../../package.json'), 'utf8'),
    ) as { peerDependencies: Record<string, string> }
    expect(pkgJson.peerDependencies['@molecule/api-ai-summarization']).toBe('^1.7.0')

    const ai: AIProvider = {
      name: 'deep-chain-ai',
      async *chat() {
        yield { type: 'text' as const, content: 'Concise deep wrapper summary.' }
        yield {
          type: 'done' as const,
          usage: { inputTokens: 8, outputTokens: 5 },
          provider: { model: 'deep-chain-model-v1' },
        }
      },
    }
    const base = createProvider({ aiProvider: ai, model: 'deep-chain-model-v1' })
    let current = base
    for (let depth = 1; depth <= 20; depth += 1) {
      current =
        depth % 2 === 0
          ? decorateSummarizer(current, { name: `wrap-${depth}` })
          : inheritSummarizerIdentity(
              { name: `inh-${depth}`, summarize: (req) => current.summarize(req) },
              current,
            )
    }

    const resolved = resolveSummarizerIdentity(current)
    expect(resolved.rootProvider).toBe(base)
    expect(resolved.model).toBe('deep-chain-model-v1')
    expect(resolved.llmConfig?.model).toBe('deep-chain-model-v1')
    expect(resolved.llmConfig?.aiProvider).toBe(ai)
  })

  it('publishes consolidated transport, onCapFailure, attempt-model, and non-localized testing contract and matches captured requests', async () => {
    const srcDir = join(dirname(__filename), '..')
    const indexSrc = readFileSync(join(srcDir, 'index.ts'), 'utf8')
    const indexDoc = indexSrc.slice(0, indexSrc.indexOf('*/'))

    expect(indexSrc).not.toContain('\u2014')
    expect(indexDoc).toContain('### Transport and Cache Contract')
    expect(indexDoc).toContain("onCapFailure: 'throw'")
    expect(indexDoc).toContain("onCapFailure: 'empty'")
    expect(indexDoc).toContain('withinCap: false')
    expect(indexDoc).toContain('No usable candidate')
    expect(indexDoc).toContain('Testing State and Constraints')

    // 1. Captured provider request layout & valid-on-retry without matching localized retry strings.
    const calls: ChatParams[] = []
    const retryReplies = [
      {
        text: 'First attempt exceeds our five word ceiling by a wide margin today.',
        model: 'attempt-1-model',
      },
      { text: 'Concise retry summary works.', model: 'attempt-2-model' },
    ]
    const retryAi: AIProvider = {
      name: 'truth-table-ai',
      async *chat(params) {
        const idx = calls.length
        calls.push({
          ...params,
          messages: params.messages.map((m) => ({ ...m })),
        })
        const step = retryReplies[Math.min(idx, retryReplies.length - 1)]!
        yield { type: 'text' as const, content: step.text }
        yield {
          type: 'done' as const,
          usage: { inputTokens: 10, outputTokens: 6 },
          provider: { model: step.model },
        }
      },
    }

    const retried = await createProvider({ aiProvider: retryAi }).summarize({
      text: 'SOURCE_TEXT_BODY: Storage nodes replicate logs.',
      focus: 'FOCUS_ANGLE: durability',
      format: 'tldr',
      maxWords: 5,
      maxCharacters: 60,
      attempts: 3,
    })
    expect(calls).toHaveLength(2)
    expect(calls[0]!.messages).toEqual([
      { role: 'user', content: 'SOURCE_TEXT_BODY: Storage nodes replicate logs.' },
    ])
    expect(calls[0]!.system).toContain('FOCUS_ANGLE: durability')
    expect(calls[0]!.system).not.toContain('SOURCE_TEXT_BODY')
    expect(calls[1]!.system).toBe(calls[0]!.system)
    expect(calls[1]!.messages.map((m) => m.role)).toEqual(['user', 'assistant', 'user'])
    expect(retried).toMatchObject({
      summary: 'Concise retry summary works.',
      withinCap: true,
      attempts: 2,
      model: 'attempt-2-model',
      prompt: calls[0]!.system,
      constraints: { maxWords: 5, maxCharacters: 60, sentences: 1, maxAttempts: 3 },
    })

    // 2. Direct default onCapFailure: 'throw' returns closest complete over-cap candidate with withinCap: false and its OWN attempt model.
    let overCapIdx = 0
    const overCapAi: AIProvider = {
      name: 'overcap-model-ai',
      async *chat() {
        overCapIdx += 1
        if (overCapIdx === 1) {
          yield { type: 'text' as const, content: 'One two three four five six.' }
          yield {
            type: 'done' as const,
            usage: { inputTokens: 8, outputTokens: 6 },
            provider: { model: 'winner-attempt-1' },
          }
          return
        }
        yield {
          type: 'text' as const,
          content: 'One two three four five six seven eight nine ten eleven.',
        }
        yield {
          type: 'done' as const,
          usage: { inputTokens: 8, outputTokens: 11 },
          provider: { model: 'longer-attempt-2' },
        }
      },
    }
    const overCapRes = await createProvider({ aiProvider: overCapAi }).summarize({
      text: 'Source prose for over-cap test.',
      format: 'tldr',
      maxWords: 4,
      attempts: 2,
    })
    expect(overCapRes).toMatchObject({
      summary: 'One two three four five six.',
      withinCap: false,
      attempts: 2,
      model: 'winner-attempt-1',
    })

    // 3. Direct default onCapFailure: 'throw' throws when zero usable candidates exist (empty/fragment or validator rejects all).
    const emptyAi = makeFakeAI(['   '], { inputTokens: 5, outputTokens: 1 }, { model: 'empty-m1' })
    await expect(
      createProvider({ aiProvider: emptyAi.ai }).summarize({
        text: 'Source prose.',
        format: 'tldr',
        maxWords: 5,
        attempts: 2,
      }),
    ).rejects.toThrow(Error)

    const rejectedAi = makeFakeAI(
      ['DRAFT placeholder.'],
      { inputTokens: 5, outputTokens: 3 },
      { model: 'rej-m1' },
    )
    await expect(
      createProvider({ aiProvider: rejectedAi.ai }).summarize({
        text: 'Source prose.',
        format: 'tldr',
        maxWords: 5,
        attempts: 2,
        validateSummary: (s) => !s.includes('DRAFT'),
      }),
    ).rejects.toThrow(Error)

    // 4. onCapFailure: 'empty' returns empty unsuccessful result for over-cap and validator-rejected runs without throwing.
    const emptyOnOverCap = await createProvider({ aiProvider: overCapAi }).summarize({
      text: 'Source prose.',
      format: 'tldr',
      maxWords: 4,
      attempts: 2,
      onCapFailure: 'empty',
    })
    expect(emptyOnOverCap).toMatchObject({
      summary: '',
      withinCap: false,
      attempts: 2,
    })

    const emptyOnValidator = await createProvider({ aiProvider: rejectedAi.ai }).summarize({
      text: 'Source prose.',
      format: 'tldr',
      maxWords: 5,
      attempts: 2,
      onCapFailure: 'empty',
      validateSummary: (s) => !s.includes('DRAFT'),
    })
    expect(emptyOnValidator).toMatchObject({
      summary: '',
      withinCap: false,
      attempts: 2,
      rejectionReason: 'invalid-output',
    })
  })
})
