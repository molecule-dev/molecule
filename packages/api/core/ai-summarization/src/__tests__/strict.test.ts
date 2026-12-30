import { beforeEach, describe, expect, it, vi } from 'vitest'

import { unbond } from '@molecule/api-bond'

import { setProvider } from '../provider.js'
import {
  countCharacters,
  countWords,
  firstSentences,
  meetsCap,
  resolveEffectiveConstraints,
  satisfiesSummaryCaps,
  summarizeStrict,
} from '../strict.js'
import type { AISummarizationProvider } from '../types.js'

describe('summarizeStrict and cap validators', () => {
  beforeEach(() => {
    unbond('ai-summarization')
  })

  it('enforces word, character, and sentence caps independently and together', async () => {
    const provider: AISummarizationProvider = {
      name: 'custom',
      summarize: vi.fn(async (input) => {
        if (input.text === 'word-only') {
          return { summary: 'Clear short summary.', withinCap: true, model: 'test-model' }
        }
        if (input.text === 'char-only') {
          return { summary: 'Concise note.', withinCap: true, model: 'test-model' }
        }
        if (input.text === 'sent-only') {
          return { summary: 'First point. Second point.', withinCap: true, model: 'test-model' }
        }
        return { summary: 'Compact two sentences. Both fit.', withinCap: true, model: 'test-model' }
      }),
    }

    const byWord = await summarizeStrict(
      { text: 'word-only', maxWords: 3 },
      { summarizer: provider },
    )
    expect(byWord).toMatchObject({
      available: true,
      summary: 'Clear short summary.',
      model: 'test-model',
    })
    expect(countWords('Clear short summary.')).toBe(3)

    const byChar = await summarizeStrict(
      { text: 'char-only', maxCharacters: 15 },
      { summarizer: provider },
    )
    expect(byChar).toMatchObject({ available: true, summary: 'Concise note.' })
    expect(countCharacters('Concise note.')).toBe(13)

    const bySent = await summarizeStrict(
      { text: 'sent-only', sentences: 2 },
      { summarizer: provider },
    )
    expect(bySent).toMatchObject({ available: true, summary: 'First point. Second point.' })

    const combined = await summarizeStrict(
      { text: 'combined', maxWords: 6, maxCharacters: 35, sentences: 2 },
      { summarizer: provider },
    )
    expect(combined).toMatchObject({
      available: true,
      summary: 'Compact two sentences. Both fit.',
    })

    // Exceeding just ONE cap in a combined request rejects the result.
    const tooManyChars = await summarizeStrict(
      { text: 'combined', maxWords: 6, maxCharacters: 20, sentences: 2 },
      { summarizer: provider },
    )
    expect(tooManyChars).toMatchObject({ available: false, reason: 'cap-exceeded' })

    const tooManySentences = await summarizeStrict(
      { text: 'combined', maxWords: 10, maxCharacters: 100, sentences: 1 },
      { summarizer: provider },
    )
    expect(tooManySentences).toMatchObject({ available: false, reason: 'cap-exceeded' })
  })

  it('rejects invalid provider withinCap:true claims across word, char, sentence, fragment, and function-word violations', async () => {
    const cases: Array<{
      name: string
      summary: string
      input: { text: string; maxWords?: number; maxCharacters?: number; sentences?: number }
      expectedReason: 'cap-exceeded' | 'invalid-output'
    }> = [
      {
        name: 'over word cap',
        summary: 'One two three four five six.',
        input: { text: 'source', maxWords: 4 },
        expectedReason: 'cap-exceeded',
      },
      {
        name: 'over character cap',
        summary: 'This summary exceeds twenty characters.',
        input: { text: 'source', maxCharacters: 20 },
        expectedReason: 'cap-exceeded',
      },
      {
        name: 'over sentence cap',
        summary: 'First sentence. Second sentence.',
        input: { text: 'source', sentences: 1 },
        expectedReason: 'cap-exceeded',
      },
      {
        name: 'missing terminal punctuation',
        summary: 'Short fragment without period',
        input: { text: 'source', maxWords: 10 },
        expectedReason: 'invalid-output',
      },
      {
        name: 'trailing incomplete sentence',
        summary: 'First sentence. Trailing cut',
        input: { text: 'source', sentences: 2 },
        expectedReason: 'invalid-output',
      },
      {
        name: 'ends on function word',
        summary: 'Summary of the.',
        input: { text: 'source', maxWords: 10 },
        expectedReason: 'invalid-output',
      },
      {
        name: 'empty string despite withinCap true',
        summary: '   ',
        input: { text: 'source', maxWords: 10 },
        expectedReason: 'invalid-output',
      },
    ]

    for (const tc of cases) {
      const lyingProvider: AISummarizationProvider = {
        name: 'lying',
        summarize: async () => ({ summary: tc.summary, withinCap: true }),
      }
      const res = await summarizeStrict(tc.input, { summarizer: lyingProvider })
      expect(res.available, tc.name).toBe(false)
      if (!res.available) {
        expect(res.reason, tc.name).toBe(tc.expectedReason)
      }
    }
  })

  it('returns provider-missing when unbonded or when provider reports missing API key, and empty-input on blank text', async () => {
    const empty = await summarizeStrict({ text: '   \n\t  ', maxWords: 20 })
    expect(empty).toMatchObject({ available: false, reason: 'empty-input' })

    const unbonded = await summarizeStrict({ text: 'Some article text.', maxWords: 20 })
    expect(unbonded).toMatchObject({ available: false, reason: 'provider-missing' })

    const missingKeyProvider: AISummarizationProvider = {
      name: 'keyless',
      summarize: async () => {
        throw new Error('OPENAI_API_KEY is missing')
      },
    }
    setProvider(missingKeyProvider)
    const noKey = await summarizeStrict({ text: 'Some article text.', maxWords: 20 })
    expect(noKey).toMatchObject({ available: false, reason: 'provider-missing' })

    const failingProvider: AISummarizationProvider = {
      name: 'broken',
      summarize: async () => {
        throw new Error('Upstream 502 Bad Gateway')
      },
    }
    const errRes = await summarizeStrict(
      { text: 'Some article text.', maxWords: 20 },
      { summarizer: failingProvider },
    )
    expect(errRes).toMatchObject({
      available: false,
      reason: 'provider-error',
      error: 'Upstream 502 Bad Gateway',
    })
  })

  it('exposes consistent helper semantics for code points, abbreviations, and effective constraints', () => {
    expect(countCharacters('Hi 🚀.')).toBe(5)
    expect(firstSentences('Use e.g. caches. Next sentence.', 1)).toBe('Use e.g. caches.')
    expect(meetsCap('Short summary.', 5, 20)).toBe(true)
    expect(satisfiesSummaryCaps('One. Two.', { sentences: 2 })).toBe(true)
    expect(satisfiesSummaryCaps('One. Two. Three.', { sentences: 2 })).toBe(false)
    expect(resolveEffectiveConstraints({ format: 'tldr', maxWords: 25 })).toEqual({
      maxWords: 25,
      sentences: 1,
      maxAttempts: 3,
    })
  })
})
