import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { beforeEach, describe, expect, it } from 'vitest'

import { type AIProvider, setProvider as setAIProvider } from '@molecule/api-ai'
import {
  type AISummarizationProvider,
  setProvider as setSummarizerProvider,
  type StrictSummary,
} from '@molecule/api-ai-summarization'
import { unbond } from '@molecule/api-bond'

import { createFileSummaryCache, summaryContentKey, summaryKey } from '../cache.js'
import { createProvider } from '../provider.js'
import {
  createPublishedSummaries,
  type PublishedSummary,
  type PublishedSummaryFailure,
  toPublishedSummaryRecord,
} from '../publication.js'

const tempCacheFile = (): string =>
  join(mkdtempSync(join(tmpdir(), 'mol-pub-sum-')), 'summaries.json')

function makeAiProvider(
  replies: string[],
  reportedModel?: string,
  name = 'test-ai',
): { ai: AIProvider; calls: number } {
  let index = 0
  const state = {
    calls: 0,
    ai: {
      name,
      async *chat() {
        const text = replies[Math.min(index, replies.length - 1)] ?? ''
        index += 1
        state.calls += 1
        yield { type: 'text' as const, content: text }
        yield {
          type: 'done' as const,
          usage: { inputTokens: 12, outputTokens: 6 },
          ...(reportedModel ? { provider: { model: reportedModel } } : {}),
        }
      },
    } satisfies AIProvider,
  }
  return state
}

describe('published summaries helper (M1)', () => {
  beforeEach(() => {
    unbond('ai')
    unbond('ai-summarization')
  })

  it('accepts a valid pronoun ending like "star it." and rejects function-word cutoffs like "each."', async () => {
    const cache = createFileSummaryCache(tempCacheFile())
    const pronounAi = makeAiProvider(
      ['Follow the project repository and star it.'],
      'summarizer-model-v1',
      'vendor-a',
    )
    const cutoffAi = makeAiProvider(
      ['Covers the primary architecture details for each.', 'Still ends on the.'],
      'summarizer-model-v1',
      'vendor-b',
    )

    const accepted = await createPublishedSummaries(
      [
        {
          id: 'stay-in-touch',
          input: { text: 'Stay in touch with repository updates and open issues.' },
        },
      ],
      {
        cache,
        summarizers: [createProvider({ aiProvider: pronounAi.ai })],
        defaults: { format: 'tldr', maxWords: 20, maxCharacters: 140 },
        prompt: 'section-tldr-v1',
        saveCache: true,
      },
    )

    expect(accepted.stats).toEqual({ total: 1, available: 1, unavailable: 0, cached: 0 })
    const row = accepted.byId['stay-in-touch']
    expect(row).toBeDefined()
    expect(row?.available).toBe(true)
    if (row?.available) {
      expect(row.summary).toBe('Follow the project repository and star it.')
      expect(row.model).toBe('summarizer-model-v1')
      expect(row.prompt).toBe('section-tldr-v1')
      expect(row.contentKey).toBe(
        summaryContentKey({
          text: 'Stay in touch with repository updates and open issues.',
          format: 'tldr',
          maxWords: 20,
          maxCharacters: 140,
        }),
      )
      expect(row.cached).toBe(false)
      expect('reason' in row).toBe(false)
      expect('error' in row).toBe(false)
    }

    // Replaying the persisted "star it." entry offline with summarizers: [] returns the cached summary directly.
    const warmReplay = await createPublishedSummaries(
      [
        {
          id: 'stay-in-touch',
          input: { text: 'Stay in touch with repository updates and open issues.' },
        },
      ],
      {
        cache: createFileSummaryCache(cache.file),
        summarizers: [],
        defaults: { format: 'tldr', maxWords: 20, maxCharacters: 140 },
        requireMetadata: true,
      },
    )
    const warmRow = warmReplay.byId['stay-in-touch']
    expect(warmRow?.available).toBe(true)
    if (warmRow?.available) {
      // With requireMetadata: true, TypeScript narrows model and prompt to non-optional string.
      const model: string = warmRow.model
      const prompt: string = warmRow.prompt
      expect(warmRow.summary).toBe('Follow the project repository and star it.')
      expect(model).toBe('summarizer-model-v1')
      expect(prompt).toBe('section-tldr-v1')
      expect(warmRow.cached).toBe(true)
    }

    const rejected = await createPublishedSummaries(
      [{ id: 'cutoff-section', input: { text: 'Architecture notes.', attempts: 2 } }],
      {
        cache: createFileSummaryCache(tempCacheFile()),
        summarizers: [createProvider({ aiProvider: cutoffAi.ai })],
        defaults: { format: 'tldr', maxWords: 20 },
        prompt: 'section-tldr-v1',
      },
    )
    expect(rejected.stats).toEqual({ total: 1, available: 0, unavailable: 1, cached: 0 })
    const badRow = rejected.byId['cutoff-section']
    expect(badRow?.available).toBe(false)
    if (badRow && !badRow.available) {
      expect(badRow.reason).toBe('cap-exceeded')
      expect('summary' in badRow).toBe(false)
      expect('model' in badRow).toBe(false)
      expect('prompt' in badRow).toBe(false)
    }
  })

  it('supports cache-first empty summarizers: [] for cold misses and warm hits without consulting global bonds', async () => {
    const file = tempCacheFile()
    const warmText = 'First section prose warmed during an online build.'
    const coldText = 'Second section prose added without any API key available.'
    const defaults = { format: 'tldr' as const, maxWords: 16, maxCharacters: 120 }

    // 1. Cold miss with summarizers: [] (even when a global bond exists).
    const bondedAi = makeAiProvider(['Global bond must not run.'], 'global-bond-v1', 'global')
    setAIProvider(bondedAi.ai)
    setSummarizerProvider(createProvider({ model: 'global-bond-v1' }))

    const coldFailures: PublishedSummaryFailure[] = []
    const coldRes = await createPublishedSummaries(
      [{ id: 'sec-warm', input: { text: warmText } }],
      {
        cache: createFileSummaryCache(file),
        summarizers: [],
        defaults,
        onFailure: (f) => coldFailures.push(f),
      },
    )

    expect(bondedAi.calls).toBe(0)
    expect(coldRes.stats).toEqual({ total: 1, available: 0, unavailable: 1, cached: 0 })
    expect(coldRes.items[0]).toEqual({
      id: 'sec-warm',
      available: false,
      contentKey: summaryContentKey({ ...defaults, text: warmText }),
      cached: false,
      reason: 'provider-missing',
      cacheKey: summaryKey({ ...defaults, text: warmText }),
    })
    expect('model' in coldRes.items[0]!).toBe(false)
    expect('summary' in coldRes.items[0]!).toBe(false)
    expect(coldFailures).toEqual([
      {
        id: 'sec-warm',
        contentKey: summaryContentKey({ ...defaults, text: warmText }),
        reason: 'provider-missing',
        cacheKey: summaryKey({ ...defaults, text: warmText }),
      },
    ])

    // 2. Warm one entry online and persist cache to disk.
    const onlineCache = createFileSummaryCache(file)
    const onlineAi = makeAiProvider(['Summarizes the warmed build section.'], 'online-v2', 'vendor')
    const warmed = await createPublishedSummaries([{ id: 'sec-warm', input: { text: warmText } }], {
      cache: onlineCache,
      summarizers: [createProvider({ aiProvider: onlineAi.ai, model: 'online-v2' })],
      defaults,
      prompt: 'section-summary-v2',
      saveCache: true,
    })
    expect(warmed.stats).toEqual({ total: 1, available: 1, unavailable: 0, cached: 0 })

    // 3. Keyless rebuild passes summarizers: [] directly (no early short-circuit):
    //    warm item is reused with stored model/prompt/contentKey, uncached item is provider-missing.
    const keylessFailures: PublishedSummaryFailure[] = []
    const reopened = createFileSummaryCache(file)
    const keyless = await createPublishedSummaries(
      [
        { id: 'sec-warm', input: { text: warmText } },
        { id: 'sec-cold', input: { text: coldText } },
      ],
      {
        cache: reopened,
        summarizers: [],
        defaults,
        onFailure: (f) => keylessFailures.push(f),
      },
    )

    expect(bondedAi.calls).toBe(0)
    expect(keyless.stats).toEqual({ total: 2, available: 1, unavailable: 1, cached: 1 })
    expect(keyless.byId['sec-warm']).toMatchObject({
      id: 'sec-warm',
      available: true,
      summary: 'Summarizes the warmed build section.',
      model: 'online-v2',
      prompt: 'section-summary-v2',
      contentKey: summaryContentKey({ ...defaults, text: warmText }),
      cached: true,
    })
    expect(keyless.byId['sec-cold']).toMatchObject({
      id: 'sec-cold',
      available: false,
      contentKey: summaryContentKey({ ...defaults, text: coldText }),
      cached: false,
      reason: 'provider-missing',
    })
    expect('summary' in keyless.byId['sec-cold']!).toBe(false)
    expect('model' in keyless.byId['sec-cold']!).toBe(false)
    expect(keylessFailures).toHaveLength(1)
    expect(keylessFailures[0]?.id).toBe('sec-cold')

    // 4. Explicit offline: true produces 'offline-cache-miss' for uncached items while keeping hits.
    const offline = await createPublishedSummaries(
      [
        { id: 'sec-warm', input: { text: warmText } },
        { id: 'sec-cold', input: { text: coldText } },
      ],
      { cache: createFileSummaryCache(file), offline: true, defaults },
    )
    expect(offline.byId['sec-warm']?.available).toBe(true)
    expect(offline.byId['sec-cold']).toMatchObject({
      id: 'sec-cold',
      available: false,
      reason: 'offline-cache-miss',
      cached: false,
    })
  })

  it('rejects conflicting and corrupted cache entries cleanly without leaking invalid rows', async () => {
    const defaults = { format: 'tldr' as const, maxWords: 12 }

    // 1. Conflicting multi-model entries for the same content key are rejected offline / with summarizers: [].
    const conflictCache = createFileSummaryCache(tempCacheFile())
    await createPublishedSummaries(
      [{ id: 'a', input: { text: 'Contested cache prose.', model: 'model-alpha' } }],
      {
        cache: conflictCache,
        summarizers: [
          createProvider({
            aiProvider: makeAiProvider(['Alpha summary text.'], 'model-alpha', 'alpha').ai,
          }),
        ],
        defaults,
        prompt: 'p1',
      },
    )
    await createPublishedSummaries(
      [{ id: 'b', input: { text: 'Contested cache prose.', model: 'model-beta' } }],
      {
        cache: conflictCache,
        summarizers: [
          createProvider({
            aiProvider: makeAiProvider(['Beta summary text.'], 'model-beta', 'beta').ai,
          }),
        ],
        defaults,
        prompt: 'p1',
      },
    )

    const contestedEmpty = await createPublishedSummaries(
      [{ id: 'contested', input: { text: 'Contested cache prose.' } }],
      { cache: conflictCache, summarizers: [], defaults },
    )
    expect(contestedEmpty.byId.contested).toMatchObject({
      id: 'contested',
      available: false,
      reason: 'provider-missing',
      cached: false,
    })
    expect('summary' in contestedEmpty.byId.contested!).toBe(false)
    expect('model' in contestedEmpty.byId.contested!).toBe(false)

    // 2. Corrupted JSON file on disk recovers cleanly as a cold cache offline and regenerates online.
    const corruptFile = tempCacheFile()
    writeFileSync(corruptFile, '{"version": 1, "entries": {BROKEN', 'utf8')
    const corruptOffline = await createPublishedSummaries(
      [{ id: 'sec-1', input: { text: 'Corrupt cache test prose.' } }],
      { cache: createFileSummaryCache(corruptFile), summarizers: [], defaults },
    )
    expect(corruptOffline.byId['sec-1']).toMatchObject({
      id: 'sec-1',
      available: false,
      reason: 'provider-missing',
    })

    // 3. Malformed / over-cap cache row is rejected on read and never published.
    const staleFile = tempCacheFile()
    const staleInput = { text: 'Over-cap cached prose.', ...defaults, maxWords: 4 }
    writeFileSync(
      staleFile,
      JSON.stringify({
        version: 1,
        entries: {
          [summaryKey({ ...staleInput, model: 'old-m', provider: 'old-p' })]: {
            summary: 'This cached summary has far more than four words.',
            withinCap: true,
            model: 'old-m',
            provider: 'old-p',
            contentKey: summaryContentKey(staleInput),
          },
          malformedRow: { summary: 12345 },
        },
      }),
      'utf8',
    )
    const staleRes = await createPublishedSummaries(
      [{ id: 'stale', input: { text: 'Over-cap cached prose.', maxWords: 4 } }],
      { cache: createFileSummaryCache(staleFile), summarizers: [], defaults },
    )
    expect(staleRes.byId.stale).toMatchObject({
      id: 'stale',
      available: false,
      reason: 'provider-missing',
      cached: false,
    })
  })

  it('preserves the ACTUAL responding model on provider fallback and omits model when all providers fail', async () => {
    const cache = createFileSummaryCache(tempCacheFile())
    const failingPrimary: AIProvider = {
      name: 'primary-vendor',
      async *chat() {
        yield { type: 'error' as const, message: 'primary 503 unavailable' }
      },
    }
    const respondingSecondary = makeAiProvider(
      ['Secondary provider produced a concise summary.'],
      'secondary-actual-v3',
      'secondary-vendor',
    )

    const primarySummarizer = createProvider({
      aiProvider: failingPrimary,
      model: 'primary-failed-v1',
    })
    const secondarySummarizer = createProvider({
      aiProvider: respondingSecondary.ai,
      model: 'secondary-alias',
    })

    const fallbackRes = await createPublishedSummaries(
      [{ id: 'sec-fallback', input: { text: 'Long prose needing fallback summarization.' } }],
      {
        cache,
        summarizers: [primarySummarizer, secondarySummarizer],
        defaults: { format: 'tldr', maxWords: 12 },
        prompt: 'fallback-prompt-v1',
      },
    )

    const row = fallbackRes.byId['sec-fallback']
    expect(row?.available).toBe(true)
    if (row?.available) {
      expect(row.summary).toBe('Secondary provider produced a concise summary.')
      expect(row.model).toBe('secondary-actual-v3')
      expect(row.model).not.toBe('primary-failed-v1')
      expect(row.model).not.toBe('secondary-alias')
      expect(row.prompt).toBe('fallback-prompt-v1')
    }

    // When every provider fails, the unavailable record MUST NOT leak any failed provider's model.
    const alsoFailing: AIProvider = {
      name: 'secondary-vendor',
      async *chat() {
        yield { type: 'error' as const, message: 'secondary timeout' }
      },
    }
    const allFailed = await createPublishedSummaries(
      [{ id: 'sec-down', input: { text: 'Prose when all providers are down.' } }],
      {
        cache: createFileSummaryCache(tempCacheFile()),
        summarizers: [
          primarySummarizer,
          createProvider({ aiProvider: alsoFailing, model: 'secondary-failed-v2' }),
        ],
        defaults: { format: 'tldr', maxWords: 12 },
      },
    )
    const downRow = allFailed.byId['sec-down']
    expect(downRow?.available).toBe(false)
    if (downRow && !downRow.available) {
      expect(downRow.reason).toBe('provider-error')
      expect(downRow.error).toContain('secondary timeout')
      expect('model' in downRow).toBe(false)
      expect('summary' in downRow).toBe(false)
      expect('prompt' in downRow).toBe(false)
    }
  })

  it('never extracts or copies source prose or headings when strict retries exhaust', async () => {
    const cache = createFileSummaryCache(tempCacheFile())
    const headingAndProse =
      'Stay in touch! Subscribe to release notes, inspect public logs, and open issues anytime.'
    const verboseAi = makeAiProvider(
      [
        'This verbose candidate summary intentionally exceeds the strict five word ceiling.',
        'Another verbose summary attempt that still exceeds the strict five word cap.',
      ],
      'verbose-v1',
      'vendor-v',
    )

    const res = await createPublishedSummaries(
      [{ id: 'touch', input: { text: headingAndProse, attempts: 2 } }],
      {
        cache,
        summarizers: [createProvider({ aiProvider: verboseAi.ai, model: 'verbose-v1' })],
        defaults: { format: 'tldr', maxWords: 5 },
        prompt: 'tldr-v1',
      },
    )

    expect(res.stats).toEqual({ total: 1, available: 0, unavailable: 1, cached: 0 })
    const row = res.byId.touch
    expect(row).toEqual({
      id: 'touch',
      available: false,
      contentKey: summaryContentKey({ text: headingAndProse, format: 'tldr', maxWords: 5 }),
      cached: false,
      reason: 'cap-exceeded',
      cacheKey: summaryKey({
        text: headingAndProse,
        format: 'tldr',
        maxWords: 5,
        model: 'verbose-v1',
        provider: 'vendor-v',
      }),
    })
    expect(JSON.stringify(row)).not.toContain('Stay in touch!')
    expect(cache.entries()).toEqual({})
  })

  it('handles missing or placeholder metadata cleanly in default mode and rejects it in requireMetadata mode', async () => {
    const input = {
      text: 'Section requiring metadata audit.',
      format: 'tldr' as const,
      maxWords: 12,
    }
    const noMetaSummarizer: AISummarizationProvider = {
      name: 'custom-no-meta',
      summarize: async () => ({
        summary: 'Concise custom summary.',
        withinCap: true,
      }),
    }
    const placeholderModelSummarizer: AISummarizationProvider = {
      name: 'custom-placeholder',
      summarize: async () => ({
        summary: 'Concise custom summary.',
        withinCap: true,
        model: 'unknown',
        prompt: 'section-tldr-v1',
      }),
    }

    // Default mode (requireMetadata: false): preserves accepted summary, omits missing/placeholder metadata.
    const lenient = await createPublishedSummaries([{ id: 'no-meta', input }], {
      cache: createFileSummaryCache(tempCacheFile()),
      summarizers: [noMetaSummarizer],
    })
    expect(lenient.byId['no-meta']).toMatchObject({
      id: 'no-meta',
      available: true,
      summary: 'Concise custom summary.',
      cached: false,
    })
    expect('model' in lenient.byId['no-meta']!).toBe(false)
    expect('prompt' in lenient.byId['no-meta']!).toBe(false)

    const placeholderLenient = await createPublishedSummaries([{ id: 'placeholder', input }], {
      cache: createFileSummaryCache(tempCacheFile()),
      summarizers: [placeholderModelSummarizer],
    })
    expect(placeholderLenient.byId.placeholder?.available).toBe(true)
    expect('model' in placeholderLenient.byId.placeholder!).toBe(false)

    // Strict metadata mode (requireMetadata: true): rejects missing model, missing prompt, and 'unknown' model.
    const failures: PublishedSummaryFailure[] = []
    const strictMissing = await createPublishedSummaries([{ id: 'no-meta', input }], {
      cache: createFileSummaryCache(tempCacheFile()),
      summarizers: [noMetaSummarizer],
      requireMetadata: true,
      onFailure: (f) => failures.push(f),
    })
    expect(strictMissing.stats).toEqual({ total: 1, available: 0, unavailable: 1, cached: 0 })
    expect(strictMissing.byId['no-meta']).toMatchObject({
      id: 'no-meta',
      available: false,
      reason: 'missing-metadata',
      cached: false,
      error: expect.stringContaining('model and prompt'),
    })
    expect('summary' in strictMissing.byId['no-meta']!).toBe(false)
    expect(failures).toHaveLength(1)
    expect(failures[0]?.reason).toBe('missing-metadata')

    const strictPlaceholder = await createPublishedSummaries([{ id: 'placeholder', input }], {
      cache: createFileSummaryCache(tempCacheFile()),
      summarizers: [placeholderModelSummarizer],
      requireMetadata: true,
    })
    expect(strictPlaceholder.byId.placeholder).toMatchObject({
      id: 'placeholder',
      available: false,
      reason: 'missing-metadata',
      error: expect.stringContaining('placeholder "unknown"'),
    })
  })

  it('toPublishedSummaryRecord enforces defensive cap validation, immutability, and id checks', () => {
    const input = { text: 'Valid source prose.', format: 'tldr' as const, maxWords: 4 }
    const forgedOverCap: StrictSummary = {
      available: true,
      summary: 'One two three four five six words.',
      model: 'forged-v1',
      prompt: 'p1',
      cached: false,
    }
    const rejected = toPublishedSummaryRecord({ id: 'sec-1', input }, forgedOverCap)
    expect(rejected).toMatchObject({
      id: 'sec-1',
      available: false,
      reason: 'cap-exceeded',
      cached: false,
    })
    expect(Object.isFrozen(rejected)).toBe(true)

    const valid: PublishedSummary = toPublishedSummaryRecord(
      { id: '  sec-2  ', input },
      {
        available: true,
        summary: '  Short valid summary.  ',
        model: '  real-model-v1  ',
        prompt: '  tldr-v1  ',
        cached: true,
        key: 'abc123',
      },
      { requireMetadata: true },
    )
    expect(valid).toEqual({
      id: 'sec-2',
      available: true,
      summary: 'Short valid summary.',
      contentKey: summaryContentKey(input),
      cached: true,
      model: 'real-model-v1',
      prompt: 'tldr-v1',
      cacheKey: 'abc123',
    })
    expect(Object.isFrozen(valid)).toBe(true)

    // Blank source text rejects even if caller passes an available StrictSummary.
    const emptySource = toPublishedSummaryRecord(
      { id: 'blank', input: { text: '   ', format: 'tldr', maxWords: 5 } },
      { available: true, summary: 'Should not publish.' },
    )
    expect(emptySource).toMatchObject({ id: 'blank', available: false, reason: 'empty-input' })

    expect(() =>
      toPublishedSummaryRecord(
        { id: '   ', input },
        { available: false, reason: 'provider-missing' },
      ),
    ).toThrow(/Invalid published summary item id/)
    expect(() =>
      toPublishedSummaryRecord(
        { id: '__proto__', input },
        { available: false, reason: 'provider-missing' },
      ),
    ).toThrow(/Invalid published summary item id/)
  })
})
