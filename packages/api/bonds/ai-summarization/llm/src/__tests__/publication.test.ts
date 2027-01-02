import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import { beforeEach, describe, expect, it } from 'vitest'

import { type AIProvider, setProvider as setAIProvider } from '@molecule/api-ai'
import {
  type AISummarizationProvider,
  setProvider as setSummarizerProvider,
  type StrictSummary,
} from '@molecule/api-ai-summarization'
import { unbond } from '@molecule/api-bond'

import {
  createFileSummaryCache,
  type SummaryCache,
  summaryContentKey,
  summaryKey,
} from '../cache.js'
import { createProvider, decorateSummarizer, withSummaryPolicy } from '../provider.js'
import {
  createPublishedSummaries,
  isProviderFailureReason,
  type PublishedSummary,
  type PublishedSummaryFailure,
  PublishedSummaryProviderError,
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
    const observedDownFailures: PublishedSummaryFailure[] = []
    const allFailed = await createPublishedSummaries(
      [{ id: 'sec-down', input: { text: 'Prose when all providers are down.' } }],
      {
        cache: createFileSummaryCache(tempCacheFile()),
        summarizers: [
          primarySummarizer,
          createProvider({ aiProvider: alsoFailing, model: 'secondary-failed-v2' }),
        ],
        defaults: { format: 'tldr', maxWords: 12 },
        onFailure: (f) => observedDownFailures.push(f),
      },
    )
    const downRow = allFailed.byId['sec-down']
    expect(downRow?.available).toBe(false)
    if (downRow && !downRow.available) {
      expect(downRow.reason).toBe('provider-error')
      expect(downRow.error).toBe('Summarization provider failed to generate a summary.')
      expect(downRow.error).not.toContain('secondary timeout')
      expect('model' in downRow).toBe(false)
      expect('summary' in downRow).toBe(false)
      expect('prompt' in downRow).toBe(false)
    }
    expect(observedDownFailures).toHaveLength(1)
    expect(observedDownFailures[0]?.error).toContain('secondary timeout')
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

  it('preserves domain names, version numbers, abbreviations, and Unicode punctuation without regex truncation', async () => {
    const cjkStop = String.fromCodePoint(0x3002)
    const fullwidthBang = String.fromCodePoint(0xff01)
    const arabicQuestion = String.fromCodePoint(0x061f)
    const devanagariDanda = String.fromCodePoint(0x0964)
    const rocket = String.fromCodePoint(0x1f680)
    const cjkText = `${String.fromCodePoint(0x65b0, 0x6a5f, 0x80fd, 0x3092, 0x516c, 0x958b)}${cjkStop}`

    const expectedByPrompt: Record<string, string> = {
      'src-domain-1': 'Example.dev launches faster static builds for modern documentation teams.',
      'src-domain-2': 'Built on node.js for predictable server workflows and clean streams.',
      'src-version': 'Release v2.1.4 improves retry latency across distributed cache builds.',
      'src-abbrev-1': 'Supports e.g. static sites, changelogs, and API guides cleanly.',
      'src-abbrev-2': 'Dr. Smith reviewed the release checklist before shipping updates.',
      'src-cjk': cjkText,
      'src-bang': `Fast rollout ready${fullwidthBang}`,
      'src-arabic': `Is the cache warm${arabicQuestion}`,
      'src-devanagari': `Build verified cleanly${devanagariDanda}`,
      'src-emoji': `Example.dev ships ${rocket} v2.1.4 on node.js.`,
    }

    const ai: AIProvider = {
      name: 'punctuation-vendor',
      async *chat(params) {
        const key = String(params.messages[0]?.content ?? '')
        yield { type: 'text' as const, content: expectedByPrompt[key] ?? 'Fallback.' }
        yield {
          type: 'done' as const,
          usage: { inputTokens: 10, outputTokens: 8 },
          provider: { model: 'punctuation-model-v1' },
        }
      },
    }

    const cache = createFileSummaryCache(tempCacheFile())
    const res = await createPublishedSummaries(
      Object.keys(expectedByPrompt).map((id) => ({ id, input: { text: id } })),
      {
        cache,
        summarizers: [createProvider({ aiProvider: ai })],
        defaults: { format: 'tldr', maxWords: 16, maxCharacters: 90, sentences: 1 },
        prompt: 'section-tldr-v1',
        saveCache: true,
        requireMetadata: true,
      },
    )

    expect(res.stats).toEqual({
      total: Object.keys(expectedByPrompt).length,
      available: Object.keys(expectedByPrompt).length,
      unavailable: 0,
      cached: 0,
    })
    for (const [id, expected] of Object.entries(expectedByPrompt)) {
      const row = res.byId[id]
      expect(row?.available, id).toBe(true)
      if (row?.available) {
        expect(row.summary, id).toBe(expected)
        expect(row.model, id).toBe('punctuation-model-v1')
        expect(row.prompt, id).toBe('section-tldr-v1')
      }
    }

    // Reopen offline with summarizers: [] and confirm every preserved summary replays unchanged.
    const replay = await createPublishedSummaries(
      Object.keys(expectedByPrompt).map((id) => ({ id, input: { text: id } })),
      {
        cache: createFileSummaryCache(cache.file),
        summarizers: [],
        defaults: { format: 'tldr', maxWords: 16, maxCharacters: 90, sentences: 1 },
        requireMetadata: true,
      },
    )
    expect(replay.stats.cached).toBe(Object.keys(expectedByPrompt).length)
    for (const [id, expected] of Object.entries(expectedByPrompt)) {
      const row = replay.byId[id]
      expect(row?.available, id).toBe(true)
      if (row?.available) expect(row.summary, id).toBe(expected)
    }
  })

  it('rejects incomplete sentences, over-cap word/char/sentence responses, and invalid cached summaries on read', async () => {
    const file = tempCacheFile()
    const defaults = { format: 'tldr' as const, maxWords: 6, maxCharacters: 45, sentences: 1 }

    // Seed cache with multiple invalid rows violating word, character, sentence, and completeness rules.
    const invalidSeeds: Array<{ id: string; text: string; cachedSummary: string }> = [
      {
        id: 'cached-over-words',
        text: 'Prose with cached over-word entry.',
        cachedSummary: 'One two three four five six seven.',
      },
      {
        id: 'cached-over-chars',
        text: 'Prose with cached over-char entry.',
        cachedSummary: 'Supercalifragilisticexpialidocious documentation summary.',
      },
      {
        id: 'cached-multi-sentence',
        text: 'Prose with two cached sentences.',
        cachedSummary: 'First sentence. Second sentence.',
      },
      {
        id: 'cached-incomplete',
        text: 'Prose with cached trailing fragment.',
        cachedSummary: 'Trailing fragment without period',
      },
    ]

    const entries: Record<string, Record<string, unknown>> = {}
    for (const seed of invalidSeeds) {
      const input = { ...defaults, text: seed.text }
      entries[summaryKey({ ...input, model: 'stale-v1', provider: 'stale-vendor' })] = {
        summary: seed.cachedSummary,
        withinCap: true,
        model: 'stale-v1',
        provider: 'stale-vendor',
        prompt: 'stale-prompt',
        contentKey: summaryContentKey(input),
      }
    }
    writeFileSync(file, JSON.stringify({ version: 1, entries }, null, 2), 'utf8')

    // Offline read with summarizers: [] revalidates every row and rejects all four invalid cached rows.
    const offlineCheck = await createPublishedSummaries(
      invalidSeeds.map((s) => ({ id: s.id, input: { text: s.text } })),
      { cache: createFileSummaryCache(file), summarizers: [], defaults },
    )
    expect(offlineCheck.stats).toEqual({ total: 4, available: 0, unavailable: 4, cached: 0 })
    for (const row of offlineCheck.items) {
      expect(row.available).toBe(false)
      if (!row.available) {
        expect(row.reason).toBe('provider-missing')
        expect('summary' in row).toBe(false)
      }
    }

    // Online call rejects bad fresh outputs (incomplete, over-words, over-chars, >sentences) and caches nothing.
    const badFreshByText: Record<string, string> = {
      'fresh-incomplete': 'Missing terminal punctuation',
      'fresh-function-word': 'Summary stops right on the.',
      'fresh-over-words': 'One two three four five six seven words.',
      'fresh-over-chars': 'Uncharacteristically lengthy architectural summarization.',
      'fresh-two-sentences': 'Sentence one. Sentence two.',
    }
    const customBadSummarizer: AISummarizationProvider = {
      name: 'bad-custom',
      summarize: async (inp) => ({
        summary: badFreshByText[inp.text] ?? '',
        withinCap: true,
        model: 'bad-model-v1',
        prompt: 'p1',
      }),
    }
    const badCache = createFileSummaryCache(tempCacheFile())
    const badRes = await createPublishedSummaries(
      Object.keys(badFreshByText).map((id) => ({ id, input: { text: id, attempts: 1 } })),
      { cache: badCache, summarizers: [customBadSummarizer], defaults },
    )
    expect(badRes.stats).toEqual({ total: 5, available: 0, unavailable: 5, cached: 0 })
    expect(badRes.byId['fresh-incomplete']).toMatchObject({
      available: false,
      reason: 'invalid-output',
    })
    expect(badRes.byId['fresh-function-word']).toMatchObject({
      available: false,
      reason: 'invalid-output',
    })
    expect(badRes.byId['fresh-over-words']).toMatchObject({
      available: false,
      reason: 'cap-exceeded',
    })
    expect(badRes.byId['fresh-over-chars']).toMatchObject({
      available: false,
      reason: 'cap-exceeded',
    })
    expect(badRes.byId['fresh-two-sentences']).toMatchObject({
      available: false,
      reason: 'cap-exceeded',
    })
    expect(badCache.entries()).toEqual({})
  })

  it('enforces explicit terminal failure policy (onProviderError / onFailure: throw) while keeping keyless and offline misses non-throwing', async () => {
    const defaults = { format: 'tldr' as const, maxWords: 10 }

    expect(isProviderFailureReason('provider-error')).toBe(true)
    expect(isProviderFailureReason('cap-exceeded')).toBe(true)
    expect(isProviderFailureReason('invalid-output')).toBe(true)
    expect(isProviderFailureReason('missing-metadata')).toBe(true)
    expect(isProviderFailureReason('provider-missing')).toBe(false)
    expect(isProviderFailureReason('offline-cache-miss')).toBe(false)
    expect(isProviderFailureReason('empty-input')).toBe(false)

    // 1. Keyless cold build (summarizers: []) and offline: true misses do NOT throw even with onProviderError: 'throw' or onFailure: 'throw'.
    const providerErrorCbCalls: PublishedSummaryFailure[] = []
    const coldThrowPolicy = await createPublishedSummaries(
      [
        { id: 'cold-item', input: { text: 'Uncached prose in keyless build.' } },
        { id: 'blank-item', input: { text: '   ' } },
      ],
      {
        cache: createFileSummaryCache(tempCacheFile()),
        summarizers: [],
        defaults,
        onFailure: 'throw',
        onProviderError: (f) => providerErrorCbCalls.push(f),
      },
    )
    expect(coldThrowPolicy.byId['cold-item']).toMatchObject({
      available: false,
      reason: 'provider-missing',
    })
    expect(coldThrowPolicy.byId['blank-item']).toMatchObject({
      available: false,
      reason: 'empty-input',
    })
    expect(providerErrorCbCalls).toEqual([])

    const offlineThrowPolicy = await createPublishedSummaries(
      [{ id: 'offline-miss', input: { text: 'Offline uncached prose.' } }],
      {
        cache: createFileSummaryCache(tempCacheFile()),
        offline: true,
        defaults,
        onProviderError: 'throw',
      },
    )
    expect(offlineThrowPolicy.byId['offline-miss']).toMatchObject({
      available: false,
      reason: 'offline-cache-miss',
    })

    // 2. Configured provider error throws PublishedSummaryProviderError under onProviderError: 'throw'
    //    while still caching succeeded siblings when saveCache: true and invoking onFailure observer.
    const cacheFile = tempCacheFile()
    const mixedAi: AIProvider = {
      name: 'mixed-vendor',
      async *chat(params) {
        const text = String(params.messages[0]?.content ?? '')
        if (text.includes('TRIGGER_503')) {
          yield { type: 'error' as const, message: 'HTTP 503 upstream down' }
          return
        }
        if (text.includes('TRIGGER_OVERCAP')) {
          yield {
            type: 'text' as const,
            content:
              'This reply intentionally exceeds the ten word ceiling by a very large margin every single time.',
          }
          yield {
            type: 'done' as const,
            usage: { inputTokens: 8, outputTokens: 8 },
            provider: { model: 'mixed-v1' },
          }
          return
        }
        yield { type: 'text' as const, content: 'Valid sibling summary.' }
        yield {
          type: 'done' as const,
          usage: { inputTokens: 8, outputTokens: 4 },
          provider: { model: 'mixed-v1' },
        }
      },
    }
    const observedAllFailures: PublishedSummaryFailure[] = []
    let caughtError: unknown
    try {
      await createPublishedSummaries(
        [
          { id: 'ok-sibling', input: { text: 'Healthy section prose.' } },
          { id: 'broken-http', input: { text: 'TRIGGER_503 section prose.' } },
          { id: 'broken-cap', input: { text: 'TRIGGER_OVERCAP section prose.', attempts: 2 } },
        ],
        {
          cache: createFileSummaryCache(cacheFile),
          summarizers: [createProvider({ aiProvider: mixedAi })],
          defaults,
          prompt: 'tldr-v1',
          saveCache: true,
          onFailure: (f) => observedAllFailures.push(f),
          onProviderError: 'throw',
        },
      )
    } catch (error) {
      caughtError = error
    }

    expect(caughtError).toBeInstanceOf(PublishedSummaryProviderError)
    const providerErr = caughtError as PublishedSummaryProviderError
    expect(providerErr.failures).toHaveLength(2)
    expect(Object.isFrozen(providerErr.failures)).toBe(true)
    expect(Object.isFrozen(providerErr.failures[0])).toBe(true)
    expect(providerErr.failures[0]).toMatchObject({
      id: 'broken-http',
      reason: 'provider-error',
      error: expect.stringContaining('HTTP 503 upstream down'),
    })
    expect(providerErr.failures[1]).toMatchObject({
      id: 'broken-cap',
      reason: 'cap-exceeded',
    })
    expect(providerErr.message).toContain('broken-http')
    expect(providerErr.message).toContain('broken-cap')
    expect(observedAllFailures).toHaveLength(2)

    // Succeeded sibling was persisted cleanly to disk despite sibling provider errors.
    const persisted = createFileSummaryCache(cacheFile)
    const replayOk = await createPublishedSummaries(
      [{ id: 'ok-sibling', input: { text: 'Healthy section prose.' } }],
      { cache: persisted, summarizers: [], defaults },
    )
    expect(replayOk.byId['ok-sibling']).toMatchObject({
      available: true,
      summary: 'Valid sibling summary.',
      model: 'mixed-v1',
      cached: true,
    })

    // 3. onFailure: 'throw' also catches missing-metadata when requireMetadata: true.
    const noMetaSummarizer: AISummarizationProvider = {
      name: 'no-meta',
      summarize: async () => ({ summary: 'Short summary.', withinCap: true }),
    }
    await expect(
      createPublishedSummaries([{ id: 'no-meta-item', input: { text: 'Section text.' } }], {
        cache: createFileSummaryCache(tempCacheFile()),
        summarizers: [noMetaSummarizer],
        defaults,
        requireMetadata: true,
        onFailure: 'throw',
      }),
    ).rejects.toThrow(PublishedSummaryProviderError)

    // 4. Conflicting or invalid policies fail fast with RangeError.
    await expect(
      createPublishedSummaries([], {
        cache: createFileSummaryCache(tempCacheFile()),
        summarizers: [],
        onFailure: 'throw',
        onProviderError: 'unavailable',
      }),
    ).rejects.toThrow(RangeError)
    await expect(
      createPublishedSummaries([], {
        cache: createFileSummaryCache(tempCacheFile()),
        summarizers: [],
        onProviderError: 'invalid-policy' as never,
      }),
    ).rejects.toThrow(RangeError)
  })

  it('surfaces failed cache writes cleanly without leaving orphan temp files', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mol-cache-write-fail-'))
    // Target path is an existing directory so renameSync(tmp, targetDir) fails.
    const targetDirAsFile = join(dir, 'summaries.json')
    mkdirSync(targetDirAsFile)

    const cache = createFileSummaryCache(targetDirAsFile)
    const ai = makeAiProvider(['Concise valid summary.'], 'write-fail-v1', 'vendor-w')

    await expect(
      createPublishedSummaries([{ id: 'sec-1', input: { text: 'Some article section.' } }], {
        cache,
        summarizers: [createProvider({ aiProvider: ai.ai })],
        defaults: { format: 'tldr', maxWords: 10 },
        saveCache: true,
      }),
    ).rejects.toThrow()

    // Orphan .tmp file created before renameSync MUST be cleaned up.
    const leftovers = readdirSync(dir).filter((name) => name.endsWith('.tmp'))
    expect(leftovers).toEqual([])

    // Parent path is an existing regular file so mkdirSync fails cleanly.
    const parentFile = join(dir, 'not-a-directory')
    writeFileSync(parentFile, 'regular-file', 'utf8')
    const badParentCache = createFileSummaryCache(join(parentFile, 'summaries.json'))
    badParentCache.set('k', { summary: 'One.' })
    expect(() => badParentCache.save()).toThrow()

    // Custom cache throwing on save() propagates loudly when saveCache: true.
    const throwingCache: SummaryCache = {
      file: '/virtual/readonly.json',
      get: () => undefined,
      set: () => {},
      entries: () => ({}),
      save: () => {
        throw new Error('ENOSPC: disk full')
      },
    }
    await expect(
      createPublishedSummaries([{ id: 'sec-2', input: { text: 'Another section.' } }], {
        cache: throwingCache,
        summarizers: [createProvider({ aiProvider: ai.ai })],
        defaults: { format: 'tldr', maxWords: 10 },
        saveCache: true,
      }),
    ).rejects.toThrow(/ENOSPC: disk full/)
  })

  it('supports independent provider swap over a shared cache with isolated keys and actual responding models', async () => {
    const file = tempCacheFile()
    const defaults = { format: 'tldr' as const, maxWords: 14, maxCharacters: 120 }
    const text = 'Shared technical section describing streaming deployments and rollbacks.'

    const providerA = makeAiProvider(
      ['Provider A describes streaming deployments cleanly.'],
      'provider-a-actual-v1',
      'vendor-alpha',
    )
    const providerB = makeAiProvider(
      ['Provider B summarizes streaming deployments and rollbacks.'],
      'provider-b-actual-v2',
      'vendor-beta',
    )

    // Run 1: summarize with Provider A.
    const cache1 = createFileSummaryCache(file)
    const resA = await createPublishedSummaries([{ id: 'deploy', input: { text } }], {
      cache: cache1,
      summarizers: [createProvider({ aiProvider: providerA.ai, model: 'alias-shared' })],
      defaults,
      prompt: 'tldr-v1',
      saveCache: true,
      requireMetadata: true,
    })
    expect(providerA.calls).toBe(1)
    expect(resA.byId.deploy).toMatchObject({
      available: true,
      summary: 'Provider A describes streaming deployments cleanly.',
      model: 'provider-a-actual-v1',
      prompt: 'tldr-v1',
      cached: false,
    })

    // Run 2: independently swap to Provider B over the SAME cache file and same alias model.
    // Provider B MUST run independently, write its own isolated cache key, and report its own model.
    const cache2 = createFileSummaryCache(file)
    const resB = await createPublishedSummaries([{ id: 'deploy', input: { text } }], {
      cache: cache2,
      summarizers: [createProvider({ aiProvider: providerB.ai, model: 'alias-shared' })],
      defaults,
      prompt: 'tldr-v1',
      saveCache: true,
      requireMetadata: true,
    })
    expect(providerB.calls).toBe(1)
    expect(resB.byId.deploy).toMatchObject({
      available: true,
      summary: 'Provider B summarizes streaming deployments and rollbacks.',
      model: 'provider-b-actual-v2',
      prompt: 'tldr-v1',
      cached: false,
    })
    expect(resA.byId.deploy).toBeDefined()
    expect(resB.byId.deploy).toBeDefined()
    expect(resB.byId.deploy!.cacheKey).toBeDefined()
    expect(resB.byId.deploy!.cacheKey).not.toBe(resA.byId.deploy!.cacheKey)
    expect(resB.byId.deploy!.contentKey).toBe(resA.byId.deploy!.contentKey)

    // Run 3: swapping back to Provider A hits A's preserved cache entry with zero new calls.
    const cache3 = createFileSummaryCache(file)
    const replayA = await createPublishedSummaries([{ id: 'deploy', input: { text } }], {
      cache: cache3,
      summarizers: [createProvider({ aiProvider: providerA.ai, model: 'alias-shared' })],
      defaults,
      requireMetadata: true,
    })
    expect(providerA.calls).toBe(1)
    expect(replayA.byId.deploy).toMatchObject({
      available: true,
      summary: 'Provider A describes streaming deployments cleanly.',
      model: 'provider-a-actual-v1',
      cached: true,
    })
  })

  it('keeps src/index.ts, src/publication.ts, and src/cache.ts free of em-dashes and documents unchanged publication', () => {
    const srcDir = join(dirname(__filename), '..')
    const indexSrc = readFileSync(join(srcDir, 'index.ts'), 'utf8')
    const pubSrc = readFileSync(join(srcDir, 'publication.ts'), 'utf8')
    const cacheSrc = readFileSync(join(srcDir, 'cache.ts'), 'utf8')

    expect(indexSrc).not.toContain('\u2014')
    expect(pubSrc).not.toContain('\u2014')
    expect(cacheSrc).not.toContain('\u2014')
    expect(indexSrc).toContain('createPublishedSummaries')
    expect(indexSrc).toContain('example.dev')
    expect(indexSrc).toContain('v2.1')
    expect(indexSrc).toContain('{ available: false }')
  })

  it('enforces validateSummary and policyId across createPublishedSummaries and toPublishedSummaryRecord, regenerating invalid cache rows and preserving valid endings', async () => {
    const file = tempCacheFile()
    const cache = createFileSummaryCache(file)
    const text = 'Subscription options let teams fund ongoing development and support.'
    const defaults = { format: 'tldr' as const, maxWords: 25, maxCharacters: 160 }

    // Seed a valid-cap but policy-violating row under the base provider key.
    const seedAi = makeAiProvider(['DRAFT placeholder text.'], 'pub-model-v1', 'openai')
    const baseSeed = createProvider({ aiProvider: seedAi.ai, model: 'pub-model-v1' })
    const seeded = await createPublishedSummaries([{ id: 'support', input: { text } }], {
      cache,
      summarizers: [baseSeed],
      defaults,
      prompt: 'section-tldr-v1',
    })
    expect(seeded.byId.support?.available).toBe(true)
    const seededKey = seeded.byId.support?.cacheKey

    const rejectDraft = (s: string) =>
      !s.includes('DRAFT') ? true : 'Draft markers cannot be published.'

    // Transparently decorated provider with validateSummary rejects the stale DRAFT row,
    // regenerates in place under the SAME cache key, and accepts "...when you can.".
    const regenAi = makeAiProvider(
      [
        'DRAFT still present.',
        'Support the project with a subscription or premium license when you can.',
      ],
      'pub-model-v1',
      'openai',
    )
    const decorated = decorateSummarizer(
      createProvider({ aiProvider: regenAi.ai, model: 'pub-model-v1' }),
      { name: 'publishing-wrapper', maxAttempts: 3 },
    )
    const published = await createPublishedSummaries([{ id: 'support', input: { text } }], {
      cache,
      summarizers: [decorated],
      defaults,
      prompt: 'section-tldr-v1',
      validateSummary: rejectDraft,
      requireMetadata: true,
    })
    expect(regenAi.calls).toBe(2)
    expect(published.byId.support).toMatchObject({
      available: true,
      cached: false,
      cacheKey: seededKey,
      model: 'pub-model-v1',
      prompt: 'section-tldr-v1',
      summary: 'Support the project with a subscription or premium license when you can.',
    })
    expect(Object.keys(cache.entries())).toHaveLength(1)

    // Exhausted policy rejection fails loudly under onProviderError: 'throw' and never leaks rejected copy.
    const failingAi = makeAiProvider(['DRAFT unpublishable.'], 'pub-model-v1', 'openai')
    const failingPolicyProvider = withSummaryPolicy(
      createProvider({ aiProvider: failingAi.ai, model: 'pub-model-v1' }),
      { id: 'strict-no-draft', maxAttempts: 2, validate: rejectDraft },
    )
    await expect(
      createPublishedSummaries([{ id: 'support', input: { text } }], {
        cache: createFileSummaryCache(tempCacheFile()),
        summarizers: [failingPolicyProvider],
        defaults,
        prompt: 'section-tldr-v1',
        onProviderError: 'throw',
      }),
    ).rejects.toThrow(PublishedSummaryProviderError)

    // toPublishedSummaryRecord independently rejects invalid summary text even if StrictSummary claims available: true.
    const forgedRecord = toPublishedSummaryRecord(
      { id: 'forged', input: { ...defaults, text } },
      { available: true, summary: 'DRAFT leaked text.', model: 'm1', prompt: 'p1' },
      { requireMetadata: true, validateSummary: rejectDraft },
    )
    expect(forgedRecord).toMatchObject({
      id: 'forged',
      available: false,
      reason: 'invalid-output',
      error: 'Draft markers cannot be published.',
    })
    expect('summary' in forgedRecord).toBe(false)
  })

  it('Wave 35 C3: keeps input.text, input.focus, and options.prompt cleanly separated across createPublishedSummaries cold runs, warm keyless replays, and changed focus', async () => {
    const SOURCE_TEXT_SENTINEL =
      'SOURCE_TEXT_SENTINEL_PUB: Edge caches revalidate stale headers using conditional ETags.'
    const FOCUS_SENTINEL_1 = 'FOCUS_SENTINEL_PUB_1: conditional ETag revalidation'
    const FOCUS_SENTINEL_2 = 'FOCUS_SENTINEL_PUB_2: cache-control directives'
    const PROVENANCE_PROMPT_A = 'PROVENANCE_PROMPT_PUB_A: tldr-v1'
    const PROVENANCE_PROMPT_B = 'PROVENANCE_PROMPT_PUB_B: tldr-v2'

    const calls: Array<{ system?: string; messages: Array<{ role: string; content: unknown }> }> =
      []
    const ai: AIProvider = {
      name: 'pub-transport-ai',
      async *chat(params) {
        calls.push(structuredClone({ system: params.system, messages: params.messages }))
        const isSecondFocus = params.system?.includes(FOCUS_SENTINEL_2)
        yield {
          type: 'text' as const,
          content: isSecondFocus
            ? 'Explains cache-control directives for edge validation.'
            : 'Edge caches revalidate stale headers using ETags.',
        }
        yield {
          type: 'done' as const,
          usage: { inputTokens: 11, outputTokens: 6 },
          provider: { model: 'pub-transport-v1' },
        }
      },
    }

    const cacheFile = tempCacheFile()
    const summarizer = createProvider({ aiProvider: ai, model: 'pub-transport-v1' })
    const defaults = { format: 'tldr' as const, maxWords: 12, maxCharacters: 100, sentences: 1 }

    // 1. Cold run sends input.text in params.messages[0], input.focus in params.system,
    //    and records options.prompt only as row.prompt provenance metadata.
    const cold = await createPublishedSummaries(
      [{ id: 'edge', input: { text: SOURCE_TEXT_SENTINEL, focus: FOCUS_SENTINEL_1 } }],
      {
        cache: createFileSummaryCache(cacheFile),
        summarizers: [summarizer],
        defaults,
        prompt: PROVENANCE_PROMPT_A,
        requireMetadata: true,
        saveCache: true,
      },
    )
    expect(calls).toHaveLength(1)
    expect(calls[0]!.messages).toEqual([{ role: 'user', content: SOURCE_TEXT_SENTINEL }])
    expect(calls[0]!.system).toContain(`Focus on: ${FOCUS_SENTINEL_1}`)
    expect(calls[0]!.system).not.toContain(PROVENANCE_PROMPT_A)
    expect(JSON.stringify(calls[0]!.messages)).not.toContain(PROVENANCE_PROMPT_A)
    expect(cold.byId.edge).toMatchObject({
      available: true,
      cached: false,
      summary: 'Edge caches revalidate stale headers using ETags.',
      model: 'pub-transport-v1',
      prompt: PROVENANCE_PROMPT_A,
    })

    // 2. Warm keyless replay with a different options.prompt hits cache without calling AI
    //    and preserves historical PROVENANCE_PROMPT_A.
    const warm = await createPublishedSummaries(
      [{ id: 'edge', input: { text: SOURCE_TEXT_SENTINEL, focus: FOCUS_SENTINEL_1 } }],
      {
        cache: createFileSummaryCache(cacheFile),
        summarizers: [],
        defaults,
        prompt: PROVENANCE_PROMPT_B,
        requireMetadata: true,
      },
    )
    expect(calls).toHaveLength(1)
    expect(warm.byId.edge).toMatchObject({
      available: true,
      cached: true,
      summary: 'Edge caches revalidate stale headers using ETags.',
      model: 'pub-transport-v1',
      prompt: PROVENANCE_PROMPT_A,
    })

    // 3. Changing input.focus alters contentKey/cacheKey and triggers a fresh call with the new focus.
    const changed = await createPublishedSummaries(
      [{ id: 'edge', input: { text: SOURCE_TEXT_SENTINEL, focus: FOCUS_SENTINEL_2 } }],
      {
        cache: createFileSummaryCache(cacheFile),
        summarizers: [summarizer],
        defaults,
        prompt: PROVENANCE_PROMPT_B,
        requireMetadata: true,
        saveCache: true,
      },
    )
    expect(calls).toHaveLength(2)
    expect(calls[1]!.messages).toEqual([{ role: 'user', content: SOURCE_TEXT_SENTINEL }])
    expect(calls[1]!.system).toContain(`Focus on: ${FOCUS_SENTINEL_2}`)
    expect(calls[1]!.system).not.toContain(PROVENANCE_PROMPT_B)
    expect(changed.byId.edge).toMatchObject({
      available: true,
      cached: false,
      summary: 'Explains cache-control directives for edge validation.',
      model: 'pub-transport-v1',
      prompt: PROVENANCE_PROMPT_B,
    })
    expect(changed.byId.edge!.contentKey).not.toBe(cold.byId.edge!.contentKey)
    expect(changed.byId.edge!.cacheKey).not.toBe(cold.byId.edge!.cacheKey)
  })

  it('W37-08: blocks ineligible cache admission before cache.set, falls back across missing-metadata candidates, validates polluted caches, preserves source-quoting and extractive tagging, and handles AbortSignal', async () => {
    const defaults = { format: 'tldr' as const, maxWords: 12, maxCharacters: 100, sentences: 1 }

    // 1. Missing/placeholder metadata candidate MUST NOT pollute cache AND falls back to valid candidate #2.
    const fallbackFile = tempCacheFile()
    const missingModelFirst: AISummarizationProvider = {
      name: 'first-no-model',
      summarize: async () => ({
        summary: 'Summary missing model.',
        withinCap: true,
        model: 'unknown',
        prompt: 'p1',
      }),
    }
    const validSecond: AISummarizationProvider = {
      name: 'second-valid',
      summarize: async () => ({
        summary: 'Backup summary with valid metadata.',
        withinCap: true,
        model: 'backup-v2',
        prompt: 'p1',
      }),
    }
    const fallbackRes = await createPublishedSummaries(
      [{ id: 'sec-1', input: { text: 'Section needing valid metadata.' } }],
      {
        cache: createFileSummaryCache(fallbackFile),
        summarizers: [missingModelFirst, validSecond],
        defaults,
        requireMetadata: true,
        saveCache: true,
      },
    )
    expect(fallbackRes.byId['sec-1']).toMatchObject({
      available: true,
      cached: false,
      summary: 'Backup summary with valid metadata.',
      model: 'backup-v2',
      prompt: 'p1',
    })
    // Cache file contains ONLY the valid candidate #2 entry (never candidate #1's placeholder row!).
    const persistedEntries = Object.values(createFileSummaryCache(fallbackFile).entries())
    expect(persistedEntries).toHaveLength(1)
    expect(persistedEntries[0]?.model).toBe('backup-v2')

    // 2. When ALL candidates fail metadata (missing model, 'unknown', 'n/a', missing prompt), ZERO cache entries are written!
    const badMetaCacheFile = tempCacheFile()
    const badMetaCache = createFileSummaryCache(badMetaCacheFile)
    const badMetaRes = await createPublishedSummaries(
      [
        { id: 'no-model', input: { text: 'Text A.' } },
        { id: 'na-model', input: { text: 'Text B.' } },
        { id: 'no-prompt', input: { text: 'Text C.' } },
      ],
      {
        cache: badMetaCache,
        summarizers: [
          {
            name: 'bad-meta-provider',
            summarize: async (inp) => {
              if (inp.text === 'Text A.') return { summary: 'Ok.', withinCap: true, prompt: 'p1' }
              if (inp.text === 'Text B.') {
                return { summary: 'Ok.', withinCap: true, model: 'n/a', prompt: 'p1' }
              }
              return { summary: 'Ok.', withinCap: true, model: 'real-v1' }
            },
          },
        ],
        defaults,
        requireMetadata: true,
        saveCache: true,
      },
    )
    expect(badMetaRes.stats).toEqual({ total: 3, available: 0, unavailable: 3, cached: 0 })
    for (const row of badMetaRes.items) {
      expect(row.available).toBe(false)
      if (!row.available) expect(row.reason).toBe('missing-metadata')
    }
    expect(badMetaCache.entries()).toEqual({})
    expect(createFileSummaryCache(badMetaCacheFile).entries()).toEqual({})

    // 3. Valid summary quoting exact source phrasing PASSES without false positive;
    //    explicit extractive summary keeps method: 'extractive' while unavailable rows omit method.
    const exactPhrase = 'Nodes checkpoint WAL segments before acknowledging writes.'
    const quoteAndMethodCache = createFileSummaryCache(tempCacheFile())
    const quoteAndMethod = await createPublishedSummaries(
      [
        { id: 'quoted', input: { text: `${exactPhrase} Snapshots rotate daily.` } },
        { id: 'extractive', input: { text: 'Explicitly extractive summary source.' } },
      ],
      {
        cache: quoteAndMethodCache,
        summarizers: [
          {
            name: 'mixed-method',
            summarize: async (inp) =>
              inp.text.startsWith('Explicitly')
                ? {
                    summary: 'Explicitly extractive summary source.',
                    withinCap: true,
                    model: 'ext-ranker-v1',
                    prompt: 'ext-v1',
                    method: 'extractive',
                  }
                : {
                    summary: exactPhrase,
                    withinCap: true,
                    model: 'llm-v1',
                    prompt: 'tldr-v1',
                  },
          },
        ],
        defaults,
        requireMetadata: true,
      },
    )
    expect(quoteAndMethod.byId.quoted).toMatchObject({
      available: true,
      summary: exactPhrase,
      model: 'llm-v1',
    })
    if (quoteAndMethod.byId.quoted?.available) {
      expect(quoteAndMethod.byId.quoted.method).toBeUndefined()
    }
    expect(quoteAndMethod.byId.extractive).toMatchObject({
      available: true,
      summary: 'Explicitly extractive summary source.',
      model: 'ext-ranker-v1',
      method: 'extractive',
    })

    // Unavailable record from toPublishedSummaryRecord never exposes method.
    const unavail = toPublishedSummaryRecord(
      { id: 'unavail', input: { text: 'Prose.', ...defaults } },
      { available: false, reason: 'provider-error', error: '502' },
    )
    expect('method' in unavail).toBe(false)

    // 4. Polluted cache entry on disk (missing prompt or placeholder model) is rejected offline and regenerated online.
    const pollutedFile = tempCacheFile()
    const pollutedText = 'Polluted publication cache text.'
    const pollutedKey = summaryKey({
      text: pollutedText,
      ...defaults,
      model: 'clean-v1',
      provider: 'clean-ai',
    })
    writeFileSync(
      pollutedFile,
      JSON.stringify({
        version: 1,
        entries: {
          [pollutedKey]: {
            summary: 'Stale polluted summary.',
            withinCap: true,
            model: 'unknown',
            provider: 'clean-ai',
            contentKey: summaryContentKey({ text: pollutedText, ...defaults }),
          },
        },
      }),
      'utf8',
    )
    const offlinePolluted = await createPublishedSummaries(
      [{ id: 'polluted', input: { text: pollutedText } }],
      {
        cache: createFileSummaryCache(pollutedFile),
        offline: true,
        defaults,
        requireMetadata: true,
      },
    )
    expect(offlinePolluted.byId.polluted).toMatchObject({
      available: false,
      reason: 'offline-cache-miss',
    })

    const regenAi = makeAiProvider(['Regenerated clean summary.'], 'clean-v1', 'clean-ai')
    const onlineRegen = await createPublishedSummaries(
      [{ id: 'polluted', input: { text: pollutedText } }],
      {
        cache: createFileSummaryCache(pollutedFile),
        summarizers: [createProvider({ aiProvider: regenAi.ai, model: 'clean-v1' })],
        defaults,
        prompt: 'clean-p1',
        requireMetadata: true,
        saveCache: true,
      },
    )
    expect(regenAi.calls).toBe(1)
    expect(onlineRegen.byId.polluted).toMatchObject({
      available: true,
      cached: false,
      summary: 'Regenerated clean summary.',
      model: 'clean-v1',
      prompt: 'clean-p1',
    })

    // 5. AbortSignal cancellation rejects cleanly without writing partial cache entries.
    const cancelFile = tempCacheFile()
    const ac = new AbortController()
    ac.abort(new Error('batch canceled'))
    await expect(
      createPublishedSummaries([{ id: 'c1', input: { text: 'Cancel prose.' } }], {
        cache: createFileSummaryCache(cancelFile),
        summarizers: [validSecond],
        defaults,
        requireMetadata: true,
        signal: ac.signal,
        saveCache: true,
      }),
    ).rejects.toThrow()
    expect(createFileSummaryCache(cancelFile).entries()).toEqual({})
  })

  it('never publishes attempt 1 model-less prefix under attempt 2 model and sanitizes raw sentinel provider exceptions from PublishedSummaryUnavailable', async () => {
    // 1. Reproduce HIGH #9: attempt 1 returns model-less 2-sentence over-cap text (whose 1-sentence
    //    prefix fits), attempt 2 returns a modeled unusable fragment. Under requireMetadata: true,
    //    attempt 1 MUST NOT be published under attempt 2's model and MUST NOT enter the cache.
    let callIdx = 0
    const mixedAi: AIProvider = {
      name: 'provenance-race-ai',
      async *chat() {
        callIdx += 1
        if (callIdx === 1) {
          yield {
            type: 'text' as const,
            content:
              'Concise lead sentence. Second sentence pushes the whole attempt over the five word ceiling.',
          }
          yield { type: 'done' as const, usage: { inputTokens: 8, outputTokens: 12 } }
          return
        }
        yield { type: 'text' as const, content: 'Unusable fragment with no terminal stop' }
        yield {
          type: 'done' as const,
          usage: { inputTokens: 8, outputTokens: 6 },
          provider: { model: 'attempt-2-wrong-model' },
        }
      },
    }
    const provCache = createFileSummaryCache(tempCacheFile())
    const provRes = await createPublishedSummaries(
      [
        {
          id: 'sec-prov',
          input: {
            text: 'Source prose for provenance test.',
            sentences: 2,
            maxWords: 5,
            attempts: 2,
          },
        },
      ],
      {
        cache: provCache,
        summarizers: [createProvider({ aiProvider: mixedAi })],
        prompt: 'section-tldr-v1',
        requireMetadata: true,
      },
    )
    expect(provRes.byId['sec-prov']).toMatchObject({
      available: false,
      reason: 'missing-metadata',
    })
    expect('model' in provRes.byId['sec-prov']!).toBe(false)
    expect(provCache.entries()).toEqual({})

    // 2. Raw sentinel exception message MUST NEVER appear in PublishedSummaryUnavailable, while
    //    remaining available to internal onFailure/onProviderError diagnostics.
    const SENTINEL = 'SENTINEL_SECRET_UPSTREAM_ERR_98765'
    const sentinelSummarizer: AISummarizationProvider = {
      name: 'sentinel-broken',
      summarize: async () => {
        throw new Error(SENTINEL)
      },
    }
    const diagFailures: PublishedSummaryFailure[] = []
    const sentinelPub = await createPublishedSummaries(
      [{ id: 'sec-err', input: { text: 'Source text.', format: 'tldr', maxWords: 12 } }],
      {
        cache: createFileSummaryCache(tempCacheFile()),
        summarizers: [sentinelSummarizer],
        prompt: 'section-tldr-v1',
        requireMetadata: true,
        onFailure: (f) => diagFailures.push(f),
      },
    )
    const errRow = sentinelPub.byId['sec-err']
    expect(errRow).toMatchObject({
      available: false,
      reason: 'provider-error',
      error: 'Summarization provider failed to generate a summary.',
    })
    expect(JSON.stringify(sentinelPub)).not.toContain(SENTINEL)
    expect(diagFailures).toHaveLength(1)
    expect(diagFailures[0]?.error).toContain(SENTINEL)

    // Direct toPublishedSummaryRecord sanitization check.
    const directSanitized = toPublishedSummaryRecord(
      { id: 'sec-direct', input: { text: 'Source text.', format: 'tldr', maxWords: 12 } },
      { available: false, reason: 'provider-error', error: SENTINEL },
    )
    expect(directSanitized.available).toBe(false)
    if (!directSanitized.available) {
      expect(directSanitized.error).toBe('Summarization provider failed to generate a summary.')
      expect(directSanitized.error).not.toContain(SENTINEL)
    }
  })

  it('W39-01: enforces mutually exclusive cache vs cacheFilePath in createPublishedSummaries and preserves warm/cold/corrupt/policy roundtrips on disk', async () => {
    const file = tempCacheFile()
    const defaults = { format: 'tldr' as const, maxWords: 16, maxCharacters: 120 }

    // 1. Both cache + cacheFilePath, neither, blank path, or ':memory:' reject immediately (even on empty items).
    await expect(
      createPublishedSummaries([], {
        cache: createFileSummaryCache(file),
        cacheFilePath: file,
        summarizers: [],
      } as unknown as Parameters<typeof createPublishedSummaries>[1]),
    ).rejects.toThrow(RangeError)
    await expect(
      createPublishedSummaries([], {
        summarizers: [],
      } as unknown as Parameters<typeof createPublishedSummaries>[1]),
    ).rejects.toThrow(RangeError)
    await expect(
      createPublishedSummaries([{ id: 's1', input: { text: 'Prose.' } }], {
        cacheFilePath: ':memory:',
        summarizers: [],
      }),
    ).rejects.toThrow(RangeError)
    await expect(
      createPublishedSummaries([{ id: 's1', input: { text: 'Prose.' } }], {
        cacheFilePath: '  ',
        summarizers: [],
      }),
    ).rejects.toThrow(RangeError)

    // 2. Cold keyless build via cacheFilePath marks items unavailable without creating an empty cache file.
    const cold = await createPublishedSummaries(
      [{ id: 'arch', input: { text: 'Nodes replicate write-ahead logs across zones.' } }],
      { cacheFilePath: file, summarizers: [], defaults, requireMetadata: true },
    )
    expect(cold.stats).toEqual({ total: 1, available: 0, unavailable: 1, cached: 0 })
    expect(cold.byId.arch).toMatchObject({ available: false, reason: 'provider-missing' })
    expect(existsSync(file)).toBe(false)

    // 3. Online seed via cacheFilePath writes atomically to disk automatically.
    const seedAi = makeAiProvider(
      ['Replicates write-ahead logs across availability zones.'],
      'pub-file-v1',
      'file-vendor',
    )
    const seeded = await createPublishedSummaries(
      [{ id: 'arch', input: { text: 'Nodes replicate write-ahead logs across zones.' } }],
      {
        cacheFilePath: file,
        summarizers: [createProvider({ aiProvider: seedAi.ai, model: 'pub-file-v1' })],
        defaults,
        prompt: 'section-tldr-v1',
        policyId: 'pol-a',
        requireMetadata: true,
      },
    )
    expect(seeded.stats).toEqual({ total: 1, available: 1, unavailable: 0, cached: 0 })
    expect(existsSync(file)).toBe(true)

    // 4. Warm keyless rebuild via cacheFilePath recovers 100% from disk with zero provider calls,
    //    while changed text or changed policyId safely misses.
    const warm = await createPublishedSummaries(
      [
        { id: 'arch', input: { text: 'Nodes replicate write-ahead logs across zones.' } },
        { id: 'changed', input: { text: 'Different section prose not yet summarized.' } },
      ],
      {
        cacheFilePath: file,
        summarizers: [],
        defaults,
        policyId: 'pol-a',
        requireMetadata: true,
      },
    )
    expect(seedAi.calls).toBe(1)
    expect(warm.stats).toEqual({ total: 2, available: 1, unavailable: 1, cached: 1 })
    expect(warm.byId.arch).toMatchObject({
      available: true,
      cached: true,
      summary: 'Replicates write-ahead logs across availability zones.',
      model: 'pub-file-v1',
      prompt: 'section-tldr-v1',
    })
    expect(warm.byId.changed).toMatchObject({ available: false, reason: 'provider-missing' })

    const policyChanged = await createPublishedSummaries(
      [{ id: 'arch', input: { text: 'Nodes replicate write-ahead logs across zones.' } }],
      {
        cacheFilePath: file,
        offline: true,
        defaults,
        policyId: 'pol-b',
        requireMetadata: true,
      },
    )
    expect(policyChanged.byId.arch).toMatchObject({
      available: false,
      reason: 'offline-cache-miss',
    })

    // 5. Corrupt JSON on disk remains safe via cacheFilePath.
    writeFileSync(file, '{corrupt json', 'utf8')
    const corruptRead = await createPublishedSummaries(
      [{ id: 'arch', input: { text: 'Nodes replicate write-ahead logs across zones.' } }],
      { cacheFilePath: file, offline: true, defaults, policyId: 'pol-a', requireMetadata: true },
    )
    expect(corruptRead.byId.arch).toMatchObject({
      available: false,
      reason: 'offline-cache-miss',
    })
  })

  it('matches documented publication state, attempt-model attribution, over-cap/invalid rejection, and cold/warm keyless revalidation', async () => {
    const srcDir = join(dirname(__filename), '..')
    const indexDoc = readFileSync(join(srcDir, 'index.ts'), 'utf8')
    expect(indexDoc).toContain("onCapFailure: 'throw'")
    expect(indexDoc).toContain("onCapFailure: 'empty'")
    expect(indexDoc).toContain('Testing State and Constraints')

    const defaults = { format: 'tldr' as const, maxWords: 6, maxCharacters: 80, attempts: 2 }

    // 1. Valid on retry publishes the winning attempt's model and persists only valid output.
    let attempt = 0
    const retryAi: AIProvider = {
      name: 'pub-retry-ai',
      async *chat() {
        attempt += 1
        if (attempt === 1) {
          yield {
            type: 'text' as const,
            content: 'This first candidate has far too many words for our six word cap.',
          }
          yield {
            type: 'done' as const,
            usage: { inputTokens: 10, outputTokens: 12 },
            provider: { model: 'attempt-1-overcap' },
          }
          return
        }
        yield { type: 'text' as const, content: 'Replicates logs across zones.' }
        yield {
          type: 'done' as const,
          usage: { inputTokens: 10, outputTokens: 5 },
          provider: { model: 'attempt-2-winner' },
        }
      },
    }
    const cacheFile = tempCacheFile()
    const online = await createPublishedSummaries(
      [
        {
          id: 'wal',
          input: { text: 'Nodes replicate logs across availability zones.', focus: 'durability' },
        },
      ],
      {
        cacheFilePath: cacheFile,
        summarizers: [createProvider({ aiProvider: retryAi })],
        defaults,
        prompt: 'pub-meta-v1',
        requireMetadata: true,
        onProviderError: 'throw',
      },
    )
    expect(attempt).toBe(2)
    expect(online.stats).toEqual({ total: 1, available: 1, unavailable: 0, cached: 0 })
    expect(online.byId.wal).toMatchObject({
      available: true,
      cached: false,
      summary: 'Replicates logs across zones.',
      model: 'attempt-2-winner',
      prompt: 'pub-meta-v1',
    })

    // 2. Warm + cold keyless revalidation with zero provider calls preserves historical prompt and does not throw under onProviderError: 'throw'.
    const keyless = await createPublishedSummaries(
      [
        {
          id: 'wal',
          input: { text: 'Nodes replicate logs across availability zones.', focus: 'durability' },
        },
        {
          id: 'cold',
          input: { text: 'Unseen paragraph without cached summary.', focus: 'durability' },
        },
      ],
      {
        cacheFilePath: cacheFile,
        summarizers: [],
        defaults,
        prompt: 'ignored-on-warm-hit',
        requireMetadata: true,
        onProviderError: 'throw',
      },
    )
    expect(attempt).toBe(2)
    expect(keyless.stats).toEqual({ total: 2, available: 1, unavailable: 1, cached: 1 })
    expect(keyless.byId.wal).toMatchObject({
      available: true,
      cached: true,
      model: 'attempt-2-winner',
      prompt: 'pub-meta-v1',
    })
    expect(keyless.byId.cold).toMatchObject({
      available: false,
      cached: false,
      reason: 'provider-missing',
    })

    // 3. Over-cap and empty/invalid provider outputs fail strict publication even when direct summarize returns over-cap.
    const alwaysOverCap = makeAiProvider(
      ['This output is always much longer than the strict six word ceiling.'],
      'overcap-pub-v1',
    )
    const overCapPub = await createPublishedSummaries(
      [{ id: 'long', input: { text: 'Long section.' } }],
      {
        cacheFilePath: tempCacheFile(),
        summarizers: [createProvider({ aiProvider: alwaysOverCap.ai })],
        defaults,
        prompt: 'pub-meta-v1',
        requireMetadata: true,
      },
    )
    expect(overCapPub.byId.long).toMatchObject({
      available: false,
      cached: false,
      reason: 'cap-exceeded',
    })

    await expect(
      createPublishedSummaries([{ id: 'long', input: { text: 'Long section.' } }], {
        cacheFilePath: tempCacheFile(),
        summarizers: [createProvider({ aiProvider: alwaysOverCap.ai })],
        defaults,
        prompt: 'pub-meta-v1',
        requireMetadata: true,
        onProviderError: 'throw',
      }),
    ).rejects.toThrow(PublishedSummaryProviderError)
  })
})
