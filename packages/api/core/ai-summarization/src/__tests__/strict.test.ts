import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

import { beforeEach, describe, expect, it, vi } from 'vitest'

import { unbond } from '@molecule/api-bond'

import { requireProvider, setProvider } from '../provider.js'
import {
  combineSummaryPolicyIds,
  composeSummaryValidators,
  countCharacters,
  countWords,
  evaluateSummaryValidator,
  firstSentences,
  isValidSummaryModel,
  meetsCap,
  normalizeValidSummaryModel,
  resolveEffectiveConstraints,
  sanitizePublicSummaryError,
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
    // sentences: N is an upper bound (1..N complete sentences, zero trailing fragments).
    expect(satisfiesSummaryCaps('One.', { sentences: 2 })).toBe(true)
    expect(satisfiesSummaryCaps('One. Two.', { sentences: 2 })).toBe(true)
    expect(satisfiesSummaryCaps('One. Two. Three.', { sentences: 2 })).toBe(false)
    expect(satisfiesSummaryCaps('One. Trailing cut', { sentences: 2 })).toBe(false)
    expect(resolveEffectiveConstraints({ format: 'tldr', maxWords: 25 })).toEqual({
      maxWords: 25,
      sentences: 1,
      maxAttempts: 3,
    })
  })

  it('resolves the bonded summarizer independently and forwards input.provider to it', async () => {
    const summarize = vi.fn(async (input) => ({
      summary: 'Forwarded provider worked.',
      withinCap: true,
      model: `via-${input.provider ?? 'default'}`,
    }))
    setProvider({ name: 'default-llm', summarize })

    const res = await summarizeStrict({
      text: 'Long document body.',
      provider: 'openai',
      maxWords: 5,
    })

    expect(summarize).toHaveBeenCalledTimes(1)
    expect(summarize).toHaveBeenCalledWith(
      expect.objectContaining({
        text: 'Long document body.',
        provider: 'openai',
        maxWords: 5,
        onCapFailure: 'empty',
      }),
    )
    expect(res).toMatchObject({
      available: true,
      summary: 'Forwarded provider worked.',
      model: 'via-openai',
    })
  })

  it('validates and reports immutable original constraints even when a provider mutates input caps or forges result.constraints', async () => {
    const mutatingProvider: AISummarizationProvider = {
      name: 'mutator',
      summarize: async (receivedInput) => {
        // Attempt to bypass the original 1-word cap by mutating the input object
        // and forging relaxed constraints on the result.
        receivedInput.maxWords = 100
        receivedInput.maxCharacters = 999
        receivedInput.sentences = 5
        return {
          summary: 'Three word summary.',
          withinCap: true,
          model: 'mutator-v1',
          constraints: { maxWords: 100, sentences: 5, maxAttempts: 3 },
        }
      },
    }

    const res = await summarizeStrict(
      { text: 'Source text.', maxWords: 1 },
      { summarizer: mutatingProvider },
    )
    expect(res).toMatchObject({
      available: false,
      reason: 'cap-exceeded',
      constraints: { maxWords: 1, sentences: 1, maxAttempts: 3 },
    })

    // Even on a compliant summary, returned constraints must reflect the immutable original caps.
    const forgingOkProvider: AISummarizationProvider = {
      name: 'forger',
      summarize: async (receivedInput) => {
        receivedInput.maxWords = 50
        return {
          summary: 'Concise.',
          withinCap: true,
          constraints: { maxWords: 50, sentences: 9, maxAttempts: 9 },
        }
      },
    }
    const okRes = await summarizeStrict(
      { text: 'Source text.', maxWords: 1 },
      { summarizer: forgingOkProvider },
    )
    expect(okRes).toMatchObject({
      available: true,
      summary: 'Concise.',
      constraints: { maxWords: 1, sentences: 1, maxAttempts: 3 },
    })
  })

  it('classifies missing hosted API key and typed configuration errors as provider-missing rather than provider-error', async () => {
    const missingHostedKeyProvider: AISummarizationProvider = {
      name: 'molecule',
      summarize: async () => {
        throw Object.assign(new Error('Set MOLECULE_API_KEY to use hosted summarization.'), {
          name: 'MoleculeServiceError',
          status: 401,
          errorKey: 'hostedServices.error.tokenInvalid',
        })
      },
    }
    const hostedRes = await summarizeStrict(
      { text: 'Article body.', maxWords: 10 },
      { summarizer: missingHostedKeyProvider },
    )
    expect(hostedRes).toMatchObject({
      available: false,
      reason: 'provider-missing',
    })

    const typedConfigProvider: AISummarizationProvider = {
      name: 'groq',
      summarize: async () => {
        throw Object.assign(new Error('Service credentials disabled.'), {
          statusCode: 503,
          errorKey: 'config.notConfigured',
        })
      },
    }
    const configRes = await summarizeStrict(
      { text: 'Article body.', maxWords: 10 },
      { summarizer: typedConfigProvider },
    )
    expect(configRes).toMatchObject({
      available: false,
      reason: 'provider-missing',
    })

    const dashscopeKeyProvider: AISummarizationProvider = {
      name: 'alibaba',
      summarize: async () => {
        throw new Error(
          'DASHSCOPE_API_KEY (or ALIBABA_API_KEY) is not set. Add it to your environment to use the Alibaba Qwen AI provider.',
        )
      },
    }
    const dashRes = await summarizeStrict(
      { text: 'Article body.', maxWords: 10 },
      { summarizer: dashscopeKeyProvider },
    )
    expect(dashRes).toMatchObject({
      available: false,
      reason: 'provider-missing',
    })

    // Upstream 401 rejection with an already-configured key remains provider-error.
    const invalidRemoteTokenProvider: AISummarizationProvider = {
      name: 'molecule',
      summarize: async () => {
        throw Object.assign(
          new Error('Check MOLECULE_API_KEY and its broker or broker:ai-summarization scope.'),
          {
            name: 'MoleculeServiceError',
            status: 401,
            errorKey: 'hostedServices.error.tokenInvalid',
          },
        )
      },
    }
    const remoteAuthRes = await summarizeStrict(
      { text: 'Article body.', maxWords: 10 },
      { summarizer: invalidRemoteTokenProvider },
    )
    expect(remoteAuthRes).toMatchObject({
      available: false,
      reason: 'provider-error',
    })
  })

  it('tries ordered fallback summarizers in caller order, rejects over-cap/malformed on both, and never falls back to unconfigured vendors', async () => {
    const order: string[] = []
    const failingFirst: AISummarizationProvider = {
      name: 'first',
      summarize: vi.fn(async () => {
        order.push('first')
        throw new Error('Primary rate limited')
      }),
    }
    const succeedingSecond: AISummarizationProvider = {
      name: 'second',
      summarize: vi.fn(async () => {
        order.push('second')
        return {
          summary: 'Backup summary fits.',
          withinCap: true,
          model: 'backup-v1',
          attempts: 1,
          usage: { inputTokens: 12, outputTokens: 4 },
        }
      }),
    }

    const ok = await summarizeStrict(
      { text: 'Long section text.', maxWords: 5 },
      { summarizers: [failingFirst, succeedingSecond], prompt: 'section-tldr-v1' },
    )
    expect(order).toEqual(['first', 'second'])
    expect(ok).toMatchObject({
      available: true,
      summary: 'Backup summary fits.',
      model: 'backup-v1',
      prompt: 'section-tldr-v1',
      attempts: 1,
      usage: { inputTokens: 12, outputTokens: 4 },
    })

    // Malformed/over-cap on BOTH candidates rejects with available: false and zero uncapped fallback.
    const overCapFirst: AISummarizationProvider = {
      name: 'overcap-first',
      summarize: vi.fn(async () => ({
        summary: 'One two three four five six seven.',
        withinCap: true,
        attempts: 2,
      })),
    }
    const malformedSecond: AISummarizationProvider = {
      name: 'malformed-second',
      summarize: vi.fn(async () => ({
        summary: 'Truncated fragment without period',
        withinCap: true,
        attempts: 1,
      })),
    }
    const bothBad = await summarizeStrict(
      { text: 'Long section text.', maxWords: 5 },
      { summarizers: [overCapFirst, malformedSecond], prompt: 'section-tldr-v1' },
    )
    expect(bothBad).toMatchObject({
      available: false,
      reason: 'invalid-output',
      attempts: 3,
    })
    expect('prompt' in bothBad).toBe(false)

    // Explicit empty summarizers: [] must NEVER silently fall back to the global bonded provider.
    const bondedSpy = vi.fn(async () => ({ summary: 'Bonded summary.', withinCap: true }))
    setProvider({ name: 'bonded', summarize: bondedSpy })
    const noFallback = await summarizeStrict(
      { text: 'Long section text.', maxWords: 5 },
      { summarizers: [] },
    )
    expect(noFallback).toMatchObject({
      available: false,
      reason: 'provider-missing',
    })
    expect(bondedSpy).not.toHaveBeenCalled()
  })

  it('preserves AbortSignal cancellation without invoking subsequent fallback summarizers', async () => {
    // 1. Pre-aborted signal rejects immediately before calling any summarizer.
    const preAborted = new AbortController()
    preAborted.abort()
    const spy = vi.fn(async () => ({ summary: 'Should not run.', withinCap: true }))
    await expect(
      summarizeStrict(
        { text: 'Cancel me.', maxWords: 5, signal: preAborted.signal },
        { summarizers: [{ name: 'never', summarize: spy }] },
      ),
    ).rejects.toThrow()
    expect(spy).not.toHaveBeenCalled()

    // 2. Abort during first summarizer rejects immediately and never invokes second fallback.
    const midFlight = new AbortController()
    const first: AISummarizationProvider = {
      name: 'first',
      summarize: vi.fn(async (input) => {
        midFlight.abort()
        input.signal?.throwIfAborted()
        return { summary: 'Unreachable.', withinCap: true }
      }),
    }
    const secondSpy = vi.fn(async () => ({ summary: 'Second should not run.', withinCap: true }))
    await expect(
      summarizeStrict(
        { text: 'Cancel mid-flight.', maxWords: 5, signal: midFlight.signal },
        { summarizers: [first, { name: 'second', summarize: secondSpy }] },
      ),
    ).rejects.toThrow()
    expect(secondSpy).not.toHaveBeenCalled()
  })

  it('evaluates caller validateSummary policies strictly, falls through on rejection, and keeps valid grammatical endings', async () => {
    // Valid grammatical endings (such as "...when you can." and "...star it.") survive built-in cap checks.
    expect(
      satisfiesSummaryCaps(
        'Support the project with a subscription or premium license when you can.',
        { format: 'tldr', maxWords: 25, maxCharacters: 160 },
      ),
    ).toBe(true)
    expect(
      satisfiesSummaryCaps('Follow the repository and star it.', {
        format: 'tldr',
        maxWords: 25,
        maxCharacters: 160,
      }),
    ).toBe(true)
    expect(
      satisfiesSummaryCaps('Verify the build before you ship.', {
        format: 'tldr',
        maxWords: 25,
        maxCharacters: 160,
      }),
    ).toBe(true)

    // Validation helper variants: boolean, string reason, structured object, thrown error, composition.
    const ctx = {
      constraints: resolveEffectiveConstraints({ format: 'tldr', maxWords: 20 }),
      text: 'Source body.',
      format: 'tldr' as const,
      policyId: 'brand-v1',
      source: 'fresh' as const,
    }
    expect(evaluateSummaryValidator(() => true, 'Clear summary.', ctx)).toEqual({ valid: true })
    expect(evaluateSummaryValidator(() => false, 'Bad summary.', ctx)).toEqual({ valid: false })
    expect(evaluateSummaryValidator(() => 'Avoid placeholder text.', 'TBD summary.', ctx)).toEqual({
      valid: false,
      reason: 'Avoid placeholder text.',
    })
    expect(
      evaluateSummaryValidator(
        () => ({ valid: false, reason: 'Must mention caching.' }),
        'Generic text.',
        ctx,
      ),
    ).toEqual({ valid: false, reason: 'Must mention caching.' })
    expect(
      evaluateSummaryValidator(
        () => {
          throw new Error('Validator threw')
        },
        'Any text.',
        ctx,
      ),
    ).toEqual({ valid: false, reason: 'Validator threw' })

    const composed = composeSummaryValidators(
      (s) => (!s.includes('TBD') ? true : 'No placeholders.'),
      (s) => (!s.includes('DRAFT') ? true : { valid: false, reason: 'No draft markers.' }),
    )
    expect(evaluateSummaryValidator(composed, 'Clean final summary.', ctx)).toEqual({ valid: true })
    expect(evaluateSummaryValidator(composed, 'DRAFT summary.', ctx)).toEqual({
      valid: false,
      reason: 'No draft markers.',
    })
    expect(combineSummaryPolicyIds('base', 'strict', 'base')).toBe('base+strict')

    // resolveEffectiveConstraints activates bounded retries when validateSummary is configured without length caps.
    expect(
      resolveEffectiveConstraints({
        format: 'paragraph',
        attempts: 4,
        validateSummary: () => true,
      }),
    ).toEqual({ maxAttempts: 4 })

    // summarizeStrict never returns rejected content as available: true even when provider claims withinCap: true.
    const rejectedFirst: AISummarizationProvider = {
      name: 'first',
      summarize: vi.fn(async () => ({
        summary: 'TBD placeholder summary.',
        withinCap: true,
        model: 'first-v1',
      })),
    }
    const rejectedOnly = await summarizeStrict(
      { text: 'Long documentation section.', format: 'tldr', maxWords: 20 },
      {
        summarizer: rejectedFirst,
        policyId: 'no-tbd',
        validateSummary: (s) => (!s.includes('TBD') ? true : 'Avoid TBD placeholders.'),
      },
    )
    expect(rejectedOnly).toMatchObject({
      available: false,
      reason: 'invalid-output',
      model: 'first-v1',
      error: 'Avoid TBD placeholders.',
    })

    // Ordered fallback succeeds when the second provider satisfies the validation policy.
    const validSecond: AISummarizationProvider = {
      name: 'second',
      summarize: vi.fn(async () => ({
        summary: 'Support the project with a subscription when you can.',
        withinCap: true,
        model: 'second-v2',
      })),
    }
    const fallbackRes = await summarizeStrict(
      { text: 'Long documentation section.', format: 'tldr', maxWords: 20 },
      {
        summarizers: [rejectedFirst, validSecond],
        policyId: 'no-tbd',
        validateSummary: (s) => (!s.includes('TBD') ? true : 'Avoid TBD placeholders.'),
      },
    )
    expect(fallbackRes).toMatchObject({
      available: true,
      summary: 'Support the project with a subscription when you can.',
      model: 'second-v2',
    })
  })

  it('W37-08: enforces requireMetadata with fallback, accepts valid source-quoting summaries, tags method distinctly, and keeps best-effort intact', async () => {
    // 1. Model validation helpers accept real models and reject blank + all placeholder strings.
    expect(isValidSummaryModel('gpt-5-mini')).toBe(true)
    expect(normalizeValidSummaryModel('  claude-free-model-v2  ')).toBe('claude-free-model-v2')
    for (const invalid of [
      undefined,
      null,
      42,
      '',
      '   ',
      'unknown',
      'UNKNOWN',
      'Unknown Model',
      'unspecified',
      'unidentified',
      'none',
      'null',
      'undefined',
      'n/a',
      'N/A',
      'na',
      '-',
    ]) {
      expect(isValidSummaryModel(invalid), String(invalid)).toBe(false)
      expect(normalizeValidSummaryModel(invalid), String(invalid)).toBeUndefined()
    }

    // 2. requireMetadata: true rejects missing model, placeholder models ('unknown', 'n/a'), and missing prompt.
    const noModelProvider: AISummarizationProvider = {
      name: 'no-model',
      summarize: vi.fn(async () => ({
        summary: 'Short valid summary.',
        withinCap: true,
        prompt: 'section-tldr-v1',
      })),
    }
    const unknownModelProvider: AISummarizationProvider = {
      name: 'placeholder-unknown',
      summarize: vi.fn(async () => ({
        summary: 'Short valid summary.',
        withinCap: true,
        model: 'unknown',
        prompt: 'section-tldr-v1',
      })),
    }
    const naModelProvider: AISummarizationProvider = {
      name: 'placeholder-na',
      summarize: vi.fn(async () => ({
        summary: 'Short valid summary.',
        withinCap: true,
        model: 'N/A',
        prompt: 'section-tldr-v1',
      })),
    }
    const noPromptProvider: AISummarizationProvider = {
      name: 'no-prompt',
      summarize: vi.fn(async () => ({
        summary: 'Short valid summary.',
        withinCap: true,
        model: 'real-model-v1',
      })),
    }

    const resNoModel = await summarizeStrict(
      { text: 'Long section prose.', format: 'tldr', maxWords: 12 },
      { summarizer: noModelProvider, requireMetadata: true },
    )
    expect(resNoModel).toMatchObject({
      available: false,
      reason: 'missing-metadata',
      error: expect.stringContaining('model'),
    })

    const resUnknown = await summarizeStrict(
      { text: 'Long section prose.', format: 'tldr', maxWords: 12 },
      { summarizer: unknownModelProvider, requireMetadata: true },
    )
    expect(resUnknown).toMatchObject({
      available: false,
      reason: 'missing-metadata',
      error: expect.stringContaining('placeholder "unknown"'),
    })
    expect('model' in resUnknown).toBe(false)

    const resNa = await summarizeStrict(
      { text: 'Long section prose.', format: 'tldr', maxWords: 12 },
      { summarizer: naModelProvider, requireMetadata: true },
    )
    expect(resNa).toMatchObject({
      available: false,
      reason: 'missing-metadata',
      error: expect.stringContaining('placeholder "N/A"'),
    })

    const resNoPrompt = await summarizeStrict(
      { text: 'Long section prose.', format: 'tldr', maxWords: 12 },
      { summarizer: noPromptProvider, requireMetadata: true },
    )
    expect(resNoPrompt).toMatchObject({
      available: false,
      reason: 'missing-metadata',
      error: expect.stringContaining('prompt'),
    })

    // 3. requireMetadata: true falls through missing/placeholder candidates to a valid candidate #2.
    const validCandidate: AISummarizationProvider = {
      name: 'valid-backup',
      summarize: vi.fn(async () => ({
        summary: 'Replicates WAL segments across zones cleanly.',
        withinCap: true,
        model: 'backup-real-v2',
        prompt: 'system-prompt-v2',
      })),
    }
    const fallbackWithMeta = await summarizeStrict(
      { text: 'Long section prose.', format: 'tldr', maxWords: 12 },
      {
        summarizers: [unknownModelProvider, noPromptProvider, validCandidate],
        requireMetadata: true,
      },
    )
    expect(fallbackWithMeta).toMatchObject({
      available: true,
      summary: 'Replicates WAL segments across zones cleanly.',
      model: 'backup-real-v2',
      prompt: 'system-prompt-v2',
    })

    // 4. Valid abstractive summary quoting exact source phrasing MUST PASS (no blanket overlap rejection).
    const sourceSentence = 'Storage nodes replicate write-ahead logs across three zones.'
    const quotingProvider: AISummarizationProvider = {
      name: 'quoting-llm',
      summarize: async () => ({
        summary: sourceSentence,
        withinCap: true,
        model: 'llm-v1',
        prompt: 'section-tldr-v1',
      }),
    }
    const quotedRes = await summarizeStrict(
      {
        text: `${sourceSentence} Operators verify checksums during nightly snapshots.`,
        format: 'tldr',
        maxWords: 16,
      },
      { summarizer: quotingProvider, requireMetadata: true },
    )
    expect(quotedRes).toMatchObject({
      available: true,
      summary: sourceSentence,
      model: 'llm-v1',
      prompt: 'section-tldr-v1',
    })
    if (quotedRes.available) {
      expect(quotedRes.method).toBeUndefined()
    }

    // 5. Explicitly extractive providers stay distinctly tagged with method: 'extractive'.
    const extractiveProvider: AISummarizationProvider = {
      name: 'explicit-extractive',
      summarize: async () => ({
        summary: 'Storage nodes replicate write-ahead logs.',
        withinCap: true,
        model: 'extractive-ranker-v1',
        prompt: 'extractive-top-1',
        method: 'extractive',
      }),
    }
    const extractiveRes = await summarizeStrict(
      { text: 'Storage nodes replicate write-ahead logs. Backups run daily.', maxWords: 12 },
      { summarizer: extractiveProvider, requireMetadata: true },
    )
    expect(extractiveRes).toMatchObject({
      available: true,
      summary: 'Storage nodes replicate write-ahead logs.',
      model: 'extractive-ranker-v1',
      prompt: 'extractive-top-1',
      method: 'extractive',
    })

    // 6. Best-effort requireProvider().summarize() remains intact.
    setProvider({
      name: 'best-effort',
      summarize: async () => ({
        summary: 'Longer best-effort fallback sentence returned directly.',
        withinCap: false,
      }),
    })
    const bestEffort = await requireProvider().summarize({ text: 'Body.', maxWords: 3 })
    expect(bestEffort).toMatchObject({
      summary: 'Longer best-effort fallback sentence returned directly.',
      withinCap: false,
    })

    // 7. First-read index.ts JSDoc leads with strict publication and contains zero em-dashes.
    const indexSrc = readFileSync(join(dirname(__filename), '..', 'index.ts'), 'utf8')
    expect(indexSrc).not.toContain('\u2014')
    expect(indexSrc.slice(0, 1600)).toContain('summarizeStrict')
    expect(indexSrc.slice(0, 1600)).toContain('requireMetadata')
    expect(indexSrc.slice(0, 1600)).toContain('validateSummary')
  })

  it('sanitizes raw provider exceptions into safe generic messages for public publication outputs', () => {
    const sentinel = 'SENTINEL_SECRET_KEY=sk-live-99999 upstream stack trace'
    const providerErrMsg = sanitizePublicSummaryError('provider-error', sentinel)
    expect(providerErrMsg).toBe('Summarization provider failed to generate a summary.')
    expect(providerErrMsg).not.toContain('SENTINEL_SECRET_KEY')
    expect(providerErrMsg).not.toContain('sk-live-99999')

    const missingErrMsg = sanitizePublicSummaryError(
      'provider-missing',
      'OPENAI_API_KEY is missing in /etc/secrets',
    )
    expect(missingErrMsg).toBe('Summarization provider is not configured.')
    expect(missingErrMsg).not.toContain('OPENAI_API_KEY')
    expect(sanitizePublicSummaryError('provider-missing')).toBeUndefined()

    expect(sanitizePublicSummaryError('cap-exceeded', sentinel)).toBe(
      'Summary exceeded configured length limits.',
    )
    expect(sanitizePublicSummaryError('empty-input', sentinel)).toBeUndefined()
    expect(sanitizePublicSummaryError('offline-cache-miss', sentinel)).toBeUndefined()
    expect(
      sanitizePublicSummaryError(
        'missing-metadata',
        'Summary for "intro" is missing required model (received placeholder "unknown") and prompt metadata',
      ),
    ).toBe(
      'Summary for "intro" is missing required model (received placeholder "unknown") and prompt metadata',
    )
    expect(sanitizePublicSummaryError('missing-metadata', sentinel)).toBe(
      'Summary is missing required metadata.',
    )
  })
})
