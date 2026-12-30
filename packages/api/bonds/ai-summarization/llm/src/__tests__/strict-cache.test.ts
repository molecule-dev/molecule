import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { beforeEach, describe, expect, it, vi } from 'vitest'

import { type AIProvider, setProvider as setAIProvider } from '@molecule/api-ai'
import {
  type AISummarizationProvider,
  setProvider as setSummarizerProvider,
} from '@molecule/api-ai-summarization'
import { unbond } from '@molecule/api-bond'

import {
  createFileSummaryCache,
  summarizeCached,
  summarizeCachedStrict,
  summarizeStrict,
  summaryContentKey,
  summaryKey,
} from '../cache.js'
import { createProvider } from '../provider.js'

const tempCacheFile = (): string =>
  join(mkdtempSync(join(tmpdir(), 'mol-strict-sum-')), 'summaries.json')

function makeAiProvider(
  replies: string[],
  reportedModel = 'model-reported-v1',
  name = 'fake-ai',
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
    const key = summaryKey({ ...input, provider: 'fake-ai' })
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
            provider: 'fake-ai',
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

  it('includes provider identity in summaryKey and isolates cached summaries across named AI providers', async () => {
    const keyDefault = summaryKey({ text: 'Provider scoped text.', maxWords: 10 })
    const keyAlpha = summaryKey({ text: 'Provider scoped text.', maxWords: 10, provider: 'alpha' })
    const keyBeta = summaryKey({ text: 'Provider scoped text.', maxWords: 10, provider: 'beta' })
    const keyAlphaModel = summaryKey({
      text: 'Provider scoped text.',
      maxWords: 10,
      model: 'shared-alias',
      provider: 'alpha',
    })
    const keyBetaModel = summaryKey({
      text: 'Provider scoped text.',
      maxWords: 10,
      model: 'shared-alias',
      provider: 'beta',
    })

    expect(keyAlpha).not.toBe(keyDefault)
    expect(keyBeta).not.toBe(keyDefault)
    expect(keyAlpha).not.toBe(keyBeta)
    expect(keyAlphaModel).not.toBe(keyBetaModel)

    // Wire two named AI providers behind the single default llm summarizer bond.
    const alphaAi = makeAiProvider(['Alpha provider summary.'], 'shared-alias')
    const betaAi = makeAiProvider(['Beta provider summary.'], 'shared-alias')
    setAIProvider('alpha', alphaAi.ai)
    setAIProvider('beta', betaAi.ai)
    setSummarizerProvider(createProvider())

    // summarizeStrict resolves the default llm summarizer and forwards input.provider.
    const directAlpha = await summarizeStrict({
      text: 'Provider scoped text.',
      maxWords: 10,
      provider: 'alpha',
    })
    expect(directAlpha).toMatchObject({
      available: true,
      summary: 'Alpha provider summary.',
      model: 'shared-alias',
    })

    const cache = createFileSummaryCache(tempCacheFile())
    const cachedAlpha = await summarizeCachedStrict(
      { text: 'Provider scoped text.', maxWords: 10, model: 'shared-alias', provider: 'alpha' },
      { cache },
    )
    const cachedBeta = await summarizeCachedStrict(
      { text: 'Provider scoped text.', maxWords: 10, model: 'shared-alias', provider: 'beta' },
      { cache },
    )
    expect(cachedAlpha).toMatchObject({
      available: true,
      summary: 'Alpha provider summary.',
      cached: false,
    })
    expect(cachedBeta).toMatchObject({
      available: true,
      summary: 'Beta provider summary.',
      cached: false,
    })

    // Offline with explicit provider hits that provider's entry; omitting provider/model is ambiguous.
    const offlineBeta = await summarizeCachedStrict(
      { text: 'Provider scoped text.', maxWords: 10, provider: 'beta' },
      { cache, offline: true },
    )
    expect(offlineBeta).toMatchObject({
      available: true,
      summary: 'Beta provider summary.',
      cached: true,
    })

    const offlineAmbiguous = await summarizeCachedStrict(
      { text: 'Provider scoped text.', maxWords: 10 },
      { cache, offline: true },
    )
    expect(offlineAmbiguous).toMatchObject({
      available: false,
      reason: 'offline-cache-miss',
      cached: false,
    })
  })

  it('isolates cached summaries by configured aiProvider identity when input.provider is omitted', async () => {
    const cache = createFileSummaryCache(tempCacheFile())
    const alphaAi = makeAiProvider(['Alpha configured summary.'], 'shared-model', 'alpha')
    const betaAi = makeAiProvider(['Beta configured summary.'], 'shared-model', 'beta')
    const alphaSummarizer = createProvider({ aiProvider: alphaAi.ai })
    const betaSummarizer = createProvider({ aiProvider: betaAi.ai })

    // Provider alpha caches a summary without input.provider.
    const alphaRes = await summarizeCachedStrict(
      { text: 'Shared article body.', maxWords: 10 },
      { cache, summarizer: alphaSummarizer },
    )
    expect(alphaRes).toMatchObject({
      available: true,
      summary: 'Alpha configured summary.',
      model: 'shared-model',
      cached: false,
    })
    expect(alphaAi.calls).toBe(1)

    // Provider beta omits input.provider and must NOT receive alpha's cached summary.
    const betaRes = await summarizeCachedStrict(
      { text: 'Shared article body.', maxWords: 10 },
      { cache, summarizer: betaSummarizer },
    )
    expect(betaRes).toMatchObject({
      available: true,
      summary: 'Beta configured summary.',
      model: 'shared-model',
      cached: false,
    })
    expect(betaAi.calls).toBe(1)
    expect(betaRes.key).not.toBe(alphaRes.key)

    // Repeat call for alpha hits alpha's own cached entry; beta hits beta's own cached entry.
    const alphaHit = await summarizeCachedStrict(
      { text: 'Shared article body.', maxWords: 10 },
      { cache, summarizer: alphaSummarizer },
    )
    const betaHit = await summarizeCachedStrict(
      { text: 'Shared article body.', maxWords: 10 },
      { cache, summarizer: betaSummarizer },
    )
    expect(alphaHit).toMatchObject({
      available: true,
      summary: 'Alpha configured summary.',
      cached: true,
    })
    expect(betaHit).toMatchObject({
      available: true,
      summary: 'Beta configured summary.',
      cached: true,
    })
    expect(alphaAi.calls).toBe(1)
    expect(betaAi.calls).toBe(1)

    // String-named aiProvider config also isolates cache keys across summarizeCached and offline reads.
    const namedCache = createFileSummaryCache(tempCacheFile())
    const namedAlpha = makeAiProvider(['Named alpha summary.'], 'shared-model', 'alpha')
    const namedBeta = makeAiProvider(['Named beta summary.'], 'shared-model', 'beta')
    setAIProvider('alpha', namedAlpha.ai)
    setAIProvider('beta', namedBeta.ai)

    const namedAlphaSummarizer = createProvider({ aiProvider: 'alpha' })
    const namedBetaSummarizer = createProvider({ aiProvider: 'beta' })

    const cachedA = await summarizeCached(
      { text: 'Named config text.', maxWords: 10 },
      { cache: namedCache, summarizer: namedAlphaSummarizer, strictCap: true },
    )
    const cachedB = await summarizeCached(
      { text: 'Named config text.', maxWords: 10 },
      { cache: namedCache, summarizer: namedBetaSummarizer, strictCap: true },
    )
    expect(cachedA).toMatchObject({ summary: 'Named alpha summary.', cached: false })
    expect(cachedB).toMatchObject({ summary: 'Named beta summary.', cached: false })
    expect(cachedB.key).not.toBe(cachedA.key)

    // Offline with configured beta summarizer hits beta's entry, not alpha's.
    const offlineB = await summarizeCachedStrict(
      { text: 'Named config text.', maxWords: 10 },
      { cache: namedCache, summarizer: namedBetaSummarizer, offline: true },
    )
    expect(offlineB).toMatchObject({
      available: true,
      summary: 'Named beta summary.',
      cached: true,
    })

    // Switching the singleton bonded AI provider behind default createProvider() also isolates keys.
    const bondCache = createFileSummaryCache(tempCacheFile())
    unbond('ai')
    setSummarizerProvider(createProvider())
    setAIProvider(makeAiProvider(['Singleton alpha summary.'], 'shared-model', 'alpha').ai)
    const bondAlpha = await summarizeCachedStrict(
      { text: 'Bonded singleton text.', maxWords: 10 },
      { cache: bondCache },
    )
    unbond('ai')
    setAIProvider(makeAiProvider(['Singleton beta summary.'], 'shared-model', 'beta').ai)
    const bondBeta = await summarizeCachedStrict(
      { text: 'Bonded singleton text.', maxWords: 10 },
      { cache: bondCache },
    )
    expect(bondAlpha).toMatchObject({
      available: true,
      summary: 'Singleton alpha summary.',
      cached: false,
    })
    expect(bondBeta).toMatchObject({
      available: true,
      summary: 'Singleton beta summary.',
      cached: false,
    })
    expect(bondBeta.key).not.toBe(bondAlpha.key)
  })

  it('resolves model-less offline ambiguity before returning a default-key cache hit', async () => {
    const cache = createFileSummaryCache(tempCacheFile())
    const defaultKey = summaryKey({ text: 'Ambiguous default prose.', maxWords: 10 })

    // Entry 1 is stored directly under the exact default (model-less, provider-less) key.
    cache.set(defaultKey, {
      summary: 'Default key summary.',
      withinCap: true,
      model: 'model-default',
      contentKey: summaryContentKey({ text: 'Ambiguous default prose.', maxWords: 10 }),
    })
    // Entry 2 is stored under an explicit model key for the exact same content and caps.
    const explicitRun = await summarizeCachedStrict(
      { text: 'Ambiguous default prose.', maxWords: 10, model: 'model-alt' },
      {
        cache,
        summarizer: createProvider({
          aiProvider: makeAiProvider(['Alternate model summary.'], 'model-alt').ai,
        }),
      },
    )
    expect(explicitRun.available).toBe(true)
    // Sanity check: the default model-less key IS present directly in the cache.
    expect(cache.get(defaultKey)?.summary).toBe('Default key summary.')

    // Model-less offline lookup MUST detect the conflict instead of silently returning the default-key hit.
    const strictOffline = await summarizeCachedStrict(
      { text: 'Ambiguous default prose.', maxWords: 10 },
      { cache, offline: true },
    )
    expect(strictOffline).toMatchObject({
      available: false,
      reason: 'offline-cache-miss',
      cached: false,
    })

    const cachedOffline = await summarizeCached(
      { text: 'Ambiguous default prose.', maxWords: 10 },
      { cache, offline: true, strictCap: true },
    )
    expect(cachedOffline).toMatchObject({
      summary: '',
      withinCap: false,
      cached: false,
    })

    // Naming the explicit model offline still resolves unambiguously.
    const exactOffline = await summarizeCachedStrict(
      { text: 'Ambiguous default prose.', maxWords: 10, model: 'model-alt' },
      { cache, offline: true },
    )
    expect(exactOffline).toMatchObject({
      available: true,
      summary: 'Alternate model summary.',
      model: 'model-alt',
      cached: true,
    })
  })

  it('keeps uncached and cached provider identities identical even if caller mutates config object after createProvider', async () => {
    const cache = createFileSummaryCache(tempCacheFile())
    const alphaAi = makeAiProvider(['Alpha summary.'], 'shared-model', 'alpha')
    const betaAi = makeAiProvider(['Beta summary.'], 'shared-model', 'beta')
    const mutableConfig = { aiProvider: alphaAi.ai }
    const summarizer = createProvider(mutableConfig)

    // Mutate caller's config object to beta AFTER createProvider(mutableConfig).
    mutableConfig.aiProvider = betaAi.ai

    // Both uncached and cached calls MUST consistently use alpha (the snapshotted config), never desyncing!
    const uncached = await summarizer.summarize({ text: 'Config mutation prose.', maxWords: 10 })
    expect(uncached.summary).toBe('Alpha summary.')
    expect(alphaAi.calls).toBe(1)
    expect(betaAi.calls).toBe(0)

    const cached = await summarizeCachedStrict(
      { text: 'Config mutation prose.', maxWords: 10 },
      { cache, summarizer },
    )
    expect(cached).toMatchObject({ available: true, summary: 'Alpha summary.', cached: false })
    expect(betaAi.calls).toBe(0)
  })

  it('supports explicit ordered fallback summarizers with isolated cache keys and zero silent vendor fallback', async () => {
    const file = tempCacheFile()
    const cache = createFileSummaryCache(file)

    let primaryShouldFail = true
    let primaryCalls = 0
    const primaryAi: AIProvider = {
      name: 'primary-vendor',
      async *chat() {
        primaryCalls += 1
        if (primaryShouldFail) {
          yield { type: 'error' as const, message: 'Primary 503 overloaded' }
          return
        }
        yield { type: 'text' as const, content: 'Primary healthy summary.' }
        yield {
          type: 'done' as const,
          usage: { inputTokens: 10, outputTokens: 5 },
          provider: { model: 'primary-v1' },
        }
      },
    }
    const secondary = makeAiProvider(
      ['Secondary fallback summary.'],
      'secondary-v2',
      'secondary-vendor',
    )
    const primarySummarizer = createProvider({ aiProvider: primaryAi, model: 'primary-v1' })
    const secondarySummarizer = createProvider({ aiProvider: secondary.ai, model: 'secondary-v2' })

    // Primary fails -> explicit ordered fallback calls secondary and stores under secondary's isolated key.
    const firstRun = await summarizeCachedStrict(
      { text: 'Fallback section body.', format: 'tldr', maxWords: 10 },
      { cache, summarizers: [primarySummarizer, secondarySummarizer], prompt: 'tldr-v1' },
    )
    expect(firstRun).toMatchObject({
      available: true,
      summary: 'Secondary fallback summary.',
      model: 'secondary-v2',
      prompt: 'tldr-v1',
      cached: false,
    })
    expect(primaryCalls).toBe(1)
    expect(secondary.calls).toBe(1)

    const primaryExpectedKey = summaryKey({
      text: 'Fallback section body.',
      format: 'tldr',
      maxWords: 10,
      model: 'primary-v1',
      provider: 'primary-vendor',
    })
    const secondaryExpectedKey = summaryKey({
      text: 'Fallback section body.',
      format: 'tldr',
      maxWords: 10,
      model: 'secondary-v2',
      provider: 'secondary-vendor',
    })
    expect(firstRun.key).toBe(secondaryExpectedKey)
    expect(cache.get(primaryExpectedKey)).toBeUndefined()
    expect(cache.get(secondaryExpectedKey)).toMatchObject({
      summary: 'Secondary fallback summary.',
      model: 'secondary-v2',
      provider: 'secondary-vendor',
      prompt: 'tldr-v1',
    })

    // While primary still fails, second run hits secondary's cache without calling secondary again.
    const secondRun = await summarizeCachedStrict(
      { text: 'Fallback section body.', format: 'tldr', maxWords: 10 },
      { cache, summarizers: [primarySummarizer, secondarySummarizer] },
    )
    expect(secondRun).toMatchObject({
      available: true,
      summary: 'Secondary fallback summary.',
      model: 'secondary-v2',
      prompt: 'tldr-v1',
      cached: true,
      key: secondaryExpectedKey,
    })
    expect(secondary.calls).toBe(1)

    // Offline with ordered summarizers resolves in priority order.
    cache.save()
    const reopened = createFileSummaryCache(file)
    const offlineOrdered = await summarizeCachedStrict(
      { text: 'Fallback section body.', format: 'tldr', maxWords: 10 },
      { cache: reopened, summarizers: [primarySummarizer, secondarySummarizer], offline: true },
    )
    expect(offlineOrdered).toMatchObject({
      available: true,
      summary: 'Secondary fallback summary.',
      model: 'secondary-v2',
      prompt: 'tldr-v1',
      cached: true,
      key: secondaryExpectedKey,
    })

    // Once primary recovers, primary writes its own isolated cache key without overwriting secondary's entry.
    primaryShouldFail = false
    const recoveredRun = await summarizeCachedStrict(
      { text: 'Fallback section body.', format: 'tldr', maxWords: 10 },
      { cache: reopened, summarizers: [primarySummarizer, secondarySummarizer], prompt: 'tldr-v1' },
    )
    expect(recoveredRun).toMatchObject({
      available: true,
      summary: 'Primary healthy summary.',
      model: 'primary-v1',
      prompt: 'tldr-v1',
      cached: false,
      key: primaryExpectedKey,
    })
    expect(reopened.get(secondaryExpectedKey)?.summary).toBe('Secondary fallback summary.')

    // Explicit summarizers: [] online NEVER falls back to global bonded provider.
    const bondedAi = makeAiProvider(['Should never run.'], 'bonded-v1', 'bonded')
    setAIProvider(bondedAi.ai)
    setSummarizerProvider(createProvider())
    const emptyOnline = await summarizeCachedStrict(
      { text: 'Unconfigured vendor text.', maxWords: 10 },
      { cache: createFileSummaryCache(tempCacheFile()), summarizers: [] },
    )
    expect(emptyOnline).toMatchObject({
      available: false,
      reason: 'provider-missing',
      cached: false,
    })
    expect(bondedAi.calls).toBe(0)

    // Explicit summarizers: [] with offline: true reuses a unique cached entry cleanly,
    // and rejects ambiguous multi-provider entries.
    const uniqueOffline = await summarizeCachedStrict(
      { text: 'Fallback section body.', format: 'tldr', maxWords: 10 },
      { cache, summarizers: [], offline: true },
    )
    expect(uniqueOffline).toMatchObject({
      available: true,
      summary: 'Secondary fallback summary.',
      prompt: 'tldr-v1',
      cached: true,
    })
    const ambiguousOffline = await summarizeCachedStrict(
      { text: 'Fallback section body.', format: 'tldr', maxWords: 10 },
      { cache: reopened, summarizers: [], offline: true },
    )
    expect(ambiguousOffline).toMatchObject({
      available: false,
      reason: 'offline-cache-miss',
      cached: false,
    })
  })

  it('rejects malformed and over-cap outputs across all ordered fallback summarizers and caches nothing', async () => {
    const cache = createFileSummaryCache(tempCacheFile())
    const overCapAi = makeAiProvider(
      [
        'This verbose candidate far exceeds the strict five word cap.',
        'Still way too many words for the five word limit.',
      ],
      'verbose-v1',
      'vendor-a',
    )
    const malformedAi = makeAiProvider(
      ['Cut off fragment without period', 'Ends on the.'],
      'malformed-v1',
      'vendor-b',
    )

    const res = await summarizeCachedStrict(
      { text: 'Strict prose.', format: 'tldr', maxWords: 5, attempts: 2 },
      {
        cache,
        summarizers: [
          createProvider({ aiProvider: overCapAi.ai }),
          createProvider({ aiProvider: malformedAi.ai }),
        ],
        prompt: 'tldr-strict',
      },
    )
    expect(res).toMatchObject({
      available: false,
      reason: 'cap-exceeded',
      cached: false,
      attempts: 4,
    })
    expect('prompt' in res).toBe(false)
    expect(cache.entries()).toEqual({})
  })

  it('preserves AbortSignal cancellation across retries and ordered fallback without mutating cache', async () => {
    const cache = createFileSummaryCache(tempCacheFile())

    // Pre-aborted signal rejects immediately and touches zero providers.
    const preController = new AbortController()
    preController.abort()
    const spyAi = makeAiProvider(['Should not run.'], 'm1', 'a')
    await expect(
      summarizeCachedStrict(
        { text: 'Abort before start.', maxWords: 10, signal: preController.signal },
        { cache, summarizers: [createProvider({ aiProvider: spyAi.ai })] },
      ),
    ).rejects.toThrow()
    expect(spyAi.calls).toBe(0)
    expect(cache.entries()).toEqual({})

    // Mid-flight abort during first summarizer rejects immediately and never tries second fallback.
    const midController = new AbortController()
    let firstCalls = 0
    const abortingAi: AIProvider = {
      name: 'aborting-primary',
      async *chat(params) {
        firstCalls += 1
        midController.abort()
        params.signal?.throwIfAborted()
        yield { type: 'text' as const, content: 'Unreachable.' }
        yield { type: 'done' as const, usage: { inputTokens: 1, outputTokens: 1 } }
      },
    }
    const backupAi = makeAiProvider(['Backup should not run.'], 'backup-v1', 'backup')

    await expect(
      summarizeCachedStrict(
        { text: 'Abort mid-flight.', maxWords: 10, attempts: 3, signal: midController.signal },
        {
          cache,
          summarizers: [
            createProvider({ aiProvider: abortingAi }),
            createProvider({ aiProvider: backupAi.ai }),
          ],
        },
      ),
    ).rejects.toThrow()
    expect(firstCalls).toBe(1)
    expect(backupAi.calls).toBe(0)
    expect(cache.entries()).toEqual({})
  })

  it('round-trips safe prompt provenance through cache without leaking raw source text or retry transcripts', async () => {
    const file = tempCacheFile()
    const cache = createFileSummaryCache(file)
    const secretSourceText = 'CONFIDENTIAL_RAW_SOURCE_TEXT_NEVER_LEAK_INTO_PROMPT_PROVENANCE'
    const { ai } = makeAiProvider(
      [
        'This initial retry candidate is much too verbose for the strict six word ceiling.',
        'Concise safe summary fits.',
      ],
      'prov-model-v1',
      'prov-vendor',
    )
    const summarizer = createProvider({ aiProvider: ai })

    // 1. Default provider prompt provenance records only the reusable system instruction.
    const defaultProv = await summarizeCachedStrict(
      { text: secretSourceText, format: 'tldr', maxWords: 6, attempts: 2 },
      { cache, summarizer },
    )
    expect(defaultProv.available).toBe(true)
    if (defaultProv.available) {
      expect(defaultProv.prompt).toContain('Summarize the user')
      expect(defaultProv.prompt).not.toContain(secretSourceText)
      expect(defaultProv.prompt).not.toContain('This initial retry candidate')
    }
    cache.save()

    // Reopen cache offline and verify default prompt provenance round-trips intact.
    const reopened = createFileSummaryCache(file)
    const offlineDefault = await summarizeCachedStrict(
      { text: secretSourceText, format: 'tldr', maxWords: 6 },
      { cache: reopened, offline: true },
    )
    expect(offlineDefault).toMatchObject({
      available: true,
      summary: 'Concise safe summary fits.',
      model: 'prov-model-v1',
      cached: true,
    })
    if (offlineDefault.available && defaultProv.available) {
      expect(offlineDefault.prompt).toBe(defaultProv.prompt)
    }

    // 2. Explicit caller prompt ID overrides default prompt and round-trips through summarizeCached too.
    const explicitFile = tempCacheFile()
    const explicitCache = createFileSummaryCache(explicitFile)
    const custom = await summarizeCached(
      { text: 'Another section.', format: 'tldr', maxWords: 8 },
      {
        cache: explicitCache,
        summarizers: [
          {
            name: 'broken',
            summarize: async () => {
              throw new Error('temporary 502')
            },
          },
          createProvider({
            aiProvider: makeAiProvider(['Explicit prompt summary.'], 'm2', 'v2').ai,
          }),
        ],
        prompt: 'editorial-tldr-v2',
        strictCap: true,
      },
    )
    expect(custom).toMatchObject({
      summary: 'Explicit prompt summary.',
      model: 'm2',
      prompt: 'editorial-tldr-v2',
      cached: false,
    })
    explicitCache.save()

    const reopenedExplicit = createFileSummaryCache(explicitFile)
    const offlineExplicit = await summarizeCachedStrict(
      { text: 'Another section.', format: 'tldr', maxWords: 8 },
      { cache: reopenedExplicit, offline: true },
    )
    expect(offlineExplicit).toMatchObject({
      available: true,
      summary: 'Explicit prompt summary.',
      model: 'm2',
      prompt: 'editorial-tldr-v2',
      cached: true,
    })
  })
})
