import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { beforeEach, describe, expect, it, vi } from 'vitest'

import type { AIProvider } from '@molecule/api-ai'
import type { AISummarizationProvider } from '@molecule/api-ai-summarization'
import { unbond } from '@molecule/api-bond'

import {
  createFileSummaryCache,
  summarizeCachedStrict,
  summaryContentKey,
  summaryKey,
} from '../cache.js'
import { createProvider } from '../provider.js'

const tempCacheFile = (): string =>
  join(mkdtempSync(join(tmpdir(), 'mol-strict-sum-')), 'summaries.json')

function makeAiProvider(
  replies: string[],
  reportedModel = 'model-reported-v1',
): { ai: AIProvider; calls: number } {
  let index = 0
  const state = {
    calls: 0,
    ai: {
      name: 'fake-ai',
      async *chat() {
        const text = replies[Math.min(index, replies.length - 1)] ?? ''
        index += 1
        state.calls += 1
        yield { type: 'text' as const, content: text }
        yield {
          type: 'done' as const,
          usage: { inputTokens: 10, outputTokens: 5 },
          provider: { model: reportedModel },
        }
      },
    } satisfies AIProvider,
  }
  return state
}

describe('summarizeCachedStrict', () => {
  beforeEach(() => {
    unbond('ai')
    unbond('ai-summarization')
  })

  it('enforces word, character, and sentence limits independently and together across retries', async () => {
    const cache = createFileSummaryCache(tempCacheFile())
    const { ai } = makeAiProvider([
      'This first attempt is definitely much too long to satisfy the tight limits.',
      'Second attempt fits words and chars.',
    ])
    const summarizer = createProvider({ aiProvider: ai })

    const res = await summarizeCachedStrict(
      {
        text: 'Long section describing caching and retries.',
        format: 'tldr',
        maxWords: 6,
        maxCharacters: 40,
        sentences: 1,
        attempts: 3,
      },
      { cache, summarizer },
    )

    expect(res).toMatchObject({
      available: true,
      summary: 'Second attempt fits words and chars.',
      model: 'model-reported-v1',
      cached: false,
      attempts: 2,
    })

    // Second call serves validated cache entry without hitting the model again.
    const hit = await summarizeCachedStrict(
      {
        text: 'Long section describing caching and retries.',
        format: 'tldr',
        maxWords: 6,
        maxCharacters: 40,
        sentences: 1,
      },
      { cache, summarizer },
    )
    expect(hit).toMatchObject({
      available: true,
      summary: 'Second attempt fits words and chars.',
      model: 'model-reported-v1',
      cached: true,
    })
  })

  it('never returns an overlong first sentence when retries exhaust (unlike best-effort summarize)', async () => {
    const cache = createFileSummaryCache(tempCacheFile())
    const longSentence =
      'This single overlong sentence contains far more words than the requested five word limit.'
    const { ai } = makeAiProvider([longSentence, longSentence])
    const summarizer = createProvider({ aiProvider: ai })

    // Best-effort API still returns the closest complete sentence with withinCap: false.
    const bestEffort = await summarizer.summarize({
      text: 'Long input prose.',
      maxWords: 5,
      sentences: 1,
      attempts: 2,
    })
    expect(bestEffort.withinCap).toBe(false)
    expect(bestEffort.summary).toBe(longSentence)

    // Strict API rejects it completely and writes nothing to cache.
    const strict = await summarizeCachedStrict(
      { text: 'Long input prose.', maxWords: 5, sentences: 1, attempts: 2 },
      { cache, summarizer },
    )
    expect(strict).toMatchObject({
      available: false,
      reason: 'cap-exceeded',
      cached: false,
    })
    expect(cache.entries()).toEqual({})
  })

  it('rejects stale or over-cap cached entries both offline and online', async () => {
    const file = tempCacheFile()
    const input = {
      text: 'Section about cache revalidation.',
      maxWords: 4,
      maxCharacters: 30,
      sentences: 1,
      model: 'gpt-test',
    }
    const key = summaryKey(input)
    const contentKey = summaryContentKey(input)

    // Seed stale over-cap entry directly on disk.
    writeFileSync(
      file,
      JSON.stringify({
        version: 1,
        entries: {
          [key]: {
            summary: 'This stale cached summary clearly exceeds four words and thirty characters.',
            withinCap: true,
            model: 'gpt-test',
            contentKey,
          },
        },
      }),
    )

    const offlineCache = createFileSummaryCache(file)
    const offlineRes = await summarizeCachedStrict(input, { cache: offlineCache, offline: true })
    expect(offlineRes).toMatchObject({
      available: false,
      reason: 'offline-cache-miss',
      cached: false,
    })

    // Online call treats stale entry as a miss, regenerates, and replaces cache with valid summary.
    const onlineCache = createFileSummaryCache(file)
    const { ai } = makeAiProvider(['Fresh valid summary.'], 'gpt-test')
    const onlineRes = await summarizeCachedStrict(input, {
      cache: onlineCache,
      summarizer: createProvider({ aiProvider: ai }),
    })
    expect(onlineRes).toMatchObject({
      available: true,
      summary: 'Fresh valid summary.',
      model: 'gpt-test',
      cached: false,
    })
    expect(onlineCache.get(key)?.summary).toBe('Fresh valid summary.')
  })

  it('rejects invalid provider claims and never caches them', async () => {
    const cache = createFileSummaryCache(tempCacheFile())
    const lyingProvider: AISummarizationProvider = {
      name: 'lying-custom',
      summarize: vi.fn(async () => ({
        summary: 'One. Two. Three.',
        withinCap: true,
        model: 'custom-v1',
      })),
    }

    const res = await summarizeCachedStrict(
      { text: 'Some text.', sentences: 2, maxWords: 10 },
      { cache, summarizer: lyingProvider },
    )
    expect(res).toMatchObject({
      available: false,
      reason: 'cap-exceeded',
      cached: false,
    })
    expect(cache.entries()).toEqual({})
  })

  it('returns provider-missing when no keys/provider are configured online, and supports keyless offline cache reuse', async () => {
    const file = tempCacheFile()
    const cache = createFileSummaryCache(file)

    // Online with no provider bonded -> provider-missing (never throws).
    const noProvider = await summarizeCachedStrict(
      { text: 'Section text without keys.', maxWords: 10 },
      { cache },
    )
    expect(noProvider).toMatchObject({
      available: false,
      reason: 'provider-missing',
      cached: false,
    })

    // Populate cache online with an explicit model, then persist to disk.
    const { ai } = makeAiProvider(['Saved offline summary.'], 'cached-model-v3')
    const populated = await summarizeCachedStrict(
      { text: 'Section text without keys.', maxWords: 10, model: 'cached-model-v3' },
      { cache, summarizer: createProvider({ aiProvider: ai }) },
    )
    expect(populated).toMatchObject({
      available: true,
      summary: 'Saved offline summary.',
      model: 'cached-model-v3',
      cached: false,
    })
    cache.save()

    // Keyless offline build omits `model` and reuses the unique validated entry.
    const reopened = createFileSummaryCache(file)
    const reused = await summarizeCachedStrict(
      { text: 'Section text without keys.', maxWords: 10 },
      { cache: reopened, offline: true },
    )
    expect(reused).toMatchObject({
      available: true,
      summary: 'Saved offline summary.',
      model: 'cached-model-v3',
      cached: true,
    })

    // Offline cache miss returns explicit offline-cache-miss.
    const miss = await summarizeCachedStrict(
      { text: 'Brand new uncached text.', maxWords: 10 },
      { cache: reopened, offline: true },
    )
    expect(miss).toMatchObject({
      available: false,
      reason: 'offline-cache-miss',
      cached: false,
    })

    // Conflicting multi-model entries are rejected as ambiguous offline when model is omitted.
    const conflictCache = createFileSummaryCache(tempCacheFile())
    const popA = await summarizeCachedStrict(
      { text: 'Shared prose.', maxWords: 10, model: 'model-a' },
      {
        cache: conflictCache,
        summarizer: createProvider({
          aiProvider: makeAiProvider(['Summary alpha.'], 'model-a').ai,
        }),
      },
    )
    const popB = await summarizeCachedStrict(
      { text: 'Shared prose.', maxWords: 10, model: 'model-b' },
      {
        cache: conflictCache,
        summarizer: createProvider({
          aiProvider: makeAiProvider(['Summary beta.'], 'model-b').ai,
        }),
      },
    )
    expect(popA.available).toBe(true)
    expect(popB.available).toBe(true)
    const ambiguous = await summarizeCachedStrict(
      { text: 'Shared prose.', maxWords: 10 },
      { cache: conflictCache, offline: true },
    )
    expect(ambiguous).toMatchObject({
      available: false,
      reason: 'offline-cache-miss',
      cached: false,
    })
  })
})
