import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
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
  type BatchSummaryFailure,
  createFileSummaryCache,
  summarizeBatchStrict,
  summarizeCached,
  summarizeCachedStrict,
  summarizeStrict,
  summaryContentKey,
  type SummaryFailureInfo,
  summaryKey,
} from '../cache.js'
import { createProvider, decorateSummarizer, withSummaryPolicy } from '../provider.js'
import { inheritSummarizerIdentity } from '../provider-config.js'
import { createPublishedSummaries, PublishedSummaryProviderError } from '../publication.js'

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

  it('treats explicit summarizers: [] as cache-first and network-free by default without consulting any globally bonded provider', async () => {
    const file = tempCacheFile()
    const warmCache = createFileSummaryCache(file)
    const vendorAi = makeAiProvider(['Warm cached section summary.'], 'vendor-v2', 'vendor-alpha')
    const warmRes = await summarizeCachedStrict(
      { text: 'Architecture overview section.', format: 'tldr', maxWords: 12 },
      {
        cache: warmCache,
        summarizers: [createProvider({ aiProvider: vendorAi.ai, model: 'vendor-v2' })],
        prompt: 'section-tldr-v1',
      },
    )
    expect(warmRes).toMatchObject({
      available: true,
      summary: 'Warm cached section summary.',
      model: 'vendor-v2',
      prompt: 'section-tldr-v1',
      cached: false,
    })
    warmCache.save()

    // Bond an unrelated global AI provider + summarizer with a model to prove summarizers: []
    // NEVER calls it and NEVER leaks its model/provider into offline identity or results.
    const bondedAi = makeAiProvider(['Bonded provider should never run.'], 'bonded-m1', 'bonded')
    setAIProvider(bondedAi.ai)
    setSummarizerProvider(createProvider({ model: 'bonded-m1' }))

    // 1. Keyless process passes summarizers: [] directly (no offline flag) -> returns cached hit!
    const reopened = createFileSummaryCache(file)
    const hit = await summarizeCachedStrict(
      { text: 'Architecture overview section.', format: 'tldr', maxWords: 12 },
      { cache: reopened, summarizers: [] },
    )
    expect(hit).toMatchObject({
      available: true,
      summary: 'Warm cached section summary.',
      model: 'vendor-v2',
      prompt: 'section-tldr-v1',
      cached: true,
    })
    expect(bondedAi.calls).toBe(0)

    // Non-strict summarizeCached also honors cache hits for summarizers: [] without calling the bond.
    const nonStrictHit = await summarizeCached(
      { text: 'Architecture overview section.', format: 'tldr', maxWords: 12 },
      { cache: reopened, summarizers: [], strictCap: true },
    )
    expect(nonStrictHit).toMatchObject({
      summary: 'Warm cached section summary.',
      model: 'vendor-v2',
      prompt: 'section-tldr-v1',
      cached: true,
    })
    expect(bondedAi.calls).toBe(0)

    // 2. Cache miss with summarizers: [] returns deterministic provider-missing without leaking bonded model.
    const miss = await summarizeCachedStrict(
      { text: 'Uncached new section.', format: 'tldr', maxWords: 12 },
      { cache: reopened, summarizers: [] },
    )
    expect(miss).toMatchObject({
      available: false,
      reason: 'provider-missing',
      cached: false,
    })
    expect(miss.model).toBeUndefined()
    expect(miss.key).toBe(
      summaryKey({ text: 'Uncached new section.', format: 'tldr', maxWords: 12 }),
    )
    expect(bondedAi.calls).toBe(0)

    // Blank input with summarizers: [] also resolves offline identity without leaking bonded model.
    const blank = await summarizeCachedStrict(
      { text: '   ', format: 'tldr', maxWords: 12 },
      { cache: reopened, summarizers: [] },
    )
    expect(blank).toMatchObject({ available: false, reason: 'empty-input', cached: false })
    expect(blank.model).toBeUndefined()

    // 3. Explicit online-only override (offline: false) with summarizers: [] skips offline cache lookup.
    const onlineOnly = await summarizeCachedStrict(
      { text: 'Architecture overview section.', format: 'tldr', maxWords: 12 },
      { cache: reopened, summarizers: [], offline: false },
    )
    expect(onlineOnly).toMatchObject({
      available: false,
      reason: 'provider-missing',
      cached: false,
    })
    expect(onlineOnly.model).toBeUndefined()
    expect(bondedAi.calls).toBe(0)

    // 4. Conflicting multi-model cache entries are rejected as ambiguous with summarizers: [].
    const conflictCache = createFileSummaryCache(tempCacheFile())
    const popAlpha = await summarizeCachedStrict(
      { text: 'Contested section.', format: 'tldr', maxWords: 10, model: 'model-a' },
      {
        cache: conflictCache,
        summarizer: createProvider({
          aiProvider: makeAiProvider(['Summary from alpha.'], 'model-a', 'alpha').ai,
        }),
      },
    )
    const popBeta = await summarizeCachedStrict(
      { text: 'Contested section.', format: 'tldr', maxWords: 10, model: 'model-b' },
      {
        cache: conflictCache,
        summarizer: createProvider({
          aiProvider: makeAiProvider(['Summary from beta.'], 'model-b', 'beta').ai,
        }),
      },
    )
    expect(popAlpha.available).toBe(true)
    expect(popBeta.available).toBe(true)
    const ambiguousEmpty = await summarizeCachedStrict(
      { text: 'Contested section.', format: 'tldr', maxWords: 10 },
      { cache: conflictCache, summarizers: [] },
    )
    expect(ambiguousEmpty).toMatchObject({
      available: false,
      reason: 'provider-missing',
      cached: false,
    })
    expect(bondedAi.calls).toBe(0)

    // 5. Invalid/over-cap/incomplete cached entries are rejected with summarizers: [].
    const invalidCache = createFileSummaryCache(tempCacheFile())
    const invalidInput = { text: 'Corrupt cached section.', format: 'tldr' as const, maxWords: 4 }
    invalidCache.set(summaryKey({ ...invalidInput, model: 'old-m', provider: 'old-p' }), {
      summary: 'Incomplete fragment without punctuation',
      withinCap: true,
      model: 'old-m',
      provider: 'old-p',
      contentKey: summaryContentKey(invalidInput),
    })
    const rejectedInvalid = await summarizeCachedStrict(invalidInput, {
      cache: invalidCache,
      summarizers: [],
    })
    expect(rejectedInvalid).toMatchObject({
      available: false,
      reason: 'provider-missing',
      cached: false,
    })
    expect(bondedAi.calls).toBe(0)
  })

  it('supports a consumer summary wrapper with no early empty-summarizers guard across online warm-up, keyless reuse, Unicode, focus, sentences, fallback, retries, and cancellation', async () => {
    const cacheFile = tempCacheFile()

    // Realistic consumer wrapper: constructs an ordered provider list from available
    // credentials (yielding [] in keyless builds) and passes it straight through to
    // summarizeCachedStrict with NO early `if (!summarizers.length)` guard.
    async function summarizeForBuild(
      input: {
        text: string
        maxWords?: number
        maxCharacters?: number
        sentences?: number
        focus?: string
        signal?: AbortSignal
      },
      opts: {
        cache: ReturnType<typeof createFileSummaryCache>
        providers: AIProvider[]
        prompt?: string
        offline?: boolean
      },
    ) {
      const summarizers = opts.providers.map((aiProvider) => createProvider({ aiProvider }))
      return summarizeCachedStrict(
        {
          text: input.text,
          format: 'tldr',
          maxWords: input.maxWords ?? 12,
          ...(input.maxCharacters !== undefined ? { maxCharacters: input.maxCharacters } : {}),
          ...(input.sentences !== undefined ? { sentences: input.sentences } : {}),
          ...(input.focus !== undefined ? { focus: input.focus } : {}),
          ...(input.signal !== undefined ? { signal: input.signal } : {}),
        },
        {
          cache: opts.cache,
          summarizers,
          ...(opts.prompt !== undefined ? { prompt: opts.prompt } : {}),
          ...(opts.offline !== undefined ? { offline: opts.offline } : {}),
        },
      )
    }

    // 1. Online build: primary fails -> falls back to secondary; secondary retries over-cap -> succeeds;
    // Unicode code-point ceiling and up-to-N sentence limits both enforce accurately.
    const failingPrimary: AIProvider = {
      name: 'primary-outage',
      async *chat() {
        yield { type: 'error' as const, message: '503 overloaded' }
      },
    }
    const retryingSecondary = makeAiProvider(
      [
        'This opening draft has way too many words to ever satisfy the strict limit.',
        'Concise build summary.',
      ],
      'secondary-v1',
      'secondary-vendor',
    )
    const onlineCache = createFileSummaryCache(cacheFile)
    const warmed = await summarizeForBuild(
      { text: 'Build pipeline section text.', maxWords: 5, focus: 'pipeline reliability' },
      {
        cache: onlineCache,
        providers: [failingPrimary, retryingSecondary.ai],
        prompt: 'build-tldr-v1',
      },
    )
    expect(warmed).toMatchObject({
      available: true,
      summary: 'Concise build summary.',
      model: 'secondary-v1',
      prompt: 'build-tldr-v1',
      cached: false,
      attempts: 2,
    })

    // Unicode character limit counts code points (surrogate-pair emoji + accented char = 1 each,
    // so UTF-16 .length is 14 while Unicode code-point count is 13).
    const unicodeSummary = `Caf${String.fromCodePoint(0x00e9)} ${String.fromCodePoint(0x1f680)} ready!`
    expect(unicodeSummary.length).toBe(14)
    const unicodeAi = makeAiProvider([unicodeSummary], 'unicode-v1', 'unicode-vendor')
    const unicodeRes = await summarizeForBuild(
      { text: 'Unicode prose.', maxWords: 5, maxCharacters: 13 },
      { cache: onlineCache, providers: [unicodeAi.ai], prompt: 'unicode-v1' },
    )
    expect(unicodeRes).toMatchObject({
      available: true,
      summary: unicodeSummary,
      model: 'unicode-v1',
      cached: false,
    })

    // sentences: 2 permits BOTH 1 complete sentence and 2 complete sentences, rejecting incomplete fragments.
    const oneOfTwoAi = makeAiProvider(['Single complete sentence.'], 'sent-v1', 'sent-vendor')
    const oneOfTwo = await summarizeForBuild(
      { text: 'Two sentence cap text.', maxWords: 10, sentences: 2 },
      { cache: onlineCache, providers: [oneOfTwoAi.ai], prompt: 'sent-v1' },
    )
    expect(oneOfTwo).toMatchObject({
      available: true,
      summary: 'Single complete sentence.',
      cached: false,
    })

    const incompleteAi = makeAiProvider(['Cut off without terminal mark'], 'inc-v1', 'inc-vendor')
    const incomplete = await summarizeForBuild(
      { text: 'Incomplete prose.', maxWords: 10, sentences: 2 },
      { cache: onlineCache, providers: [incompleteAi.ai] },
    )
    expect(incomplete).toMatchObject({
      available: false,
      reason: 'cap-exceeded',
      cached: false,
    })

    onlineCache.save()

    // 2. Keyless process (`providers: []` -> `summarizers: []`) reuses the warmed cache automatically.
    const keylessCache = createFileSummaryCache(cacheFile)
    const keylessHit = await summarizeForBuild(
      { text: 'Build pipeline section text.', maxWords: 5, focus: 'pipeline reliability' },
      { cache: keylessCache, providers: [], prompt: 'different-non-key-prompt-id' },
    )
    expect(keylessHit).toMatchObject({
      available: true,
      summary: 'Concise build summary.',
      model: 'secondary-v1',
      // Cached read returns the stored prompt provenance that produced the entry.
      prompt: 'build-tldr-v1',
      cached: true,
    })

    // Changing input.focus hashes to a distinct contentKey and misses cleanly.
    const focusChanged = await summarizeForBuild(
      { text: 'Build pipeline section text.', maxWords: 5, focus: 'cost optimization' },
      { cache: keylessCache, providers: [] },
    )
    expect(focusChanged).toMatchObject({
      available: false,
      reason: 'provider-missing',
      cached: false,
    })

    // Pre-aborted signal still rejects immediately even with empty providers.
    const aborted = new AbortController()
    aborted.abort()
    await expect(
      summarizeForBuild(
        { text: 'Build pipeline section text.', maxWords: 5, signal: aborted.signal },
        { cache: keylessCache, providers: [] },
      ),
    ).rejects.toThrow()
  })

  it('deduplicates identical concurrent summarizeCachedStrict calls with ref-counted AbortSignal isolation', async () => {
    const cache = createFileSummaryCache(tempCacheFile())
    let calls = 0
    let releaseFirst!: () => void
    const gate = new Promise<void>((resolve) => {
      releaseFirst = resolve
    })
    const slowAi: AIProvider = {
      name: 'dedup-ai',
      async *chat(params) {
        calls += 1
        await gate
        params.signal?.throwIfAborted()
        yield { type: 'text' as const, content: 'Shared deduplicated summary.' }
        yield {
          type: 'done' as const,
          usage: { inputTokens: 12, outputTokens: 6 },
          provider: { model: 'dedup-v1' },
        }
      },
    }
    const summarizer = createProvider({ aiProvider: slowAi })

    // Three concurrent calls with whitespace-equivalent identical text share ONE provider call.
    const p1 = summarizeCachedStrict(
      { text: 'Concurrent   article section.', format: 'tldr', maxWords: 10 },
      { cache, summarizer, prompt: 'dedup-v1' },
    )
    const p2 = summarizeCachedStrict(
      { text: ' Concurrent article section.\n', format: 'tldr', maxWords: 10 },
      { cache, summarizer, prompt: 'dedup-v1' },
    )
    const cancelA = new AbortController()
    const p3 = summarizeCachedStrict(
      {
        text: 'Concurrent article section.',
        format: 'tldr',
        maxWords: 10,
        signal: cancelA.signal,
      },
      { cache, summarizer, prompt: 'dedup-v1' },
    )

    // Aborting one waiter rejects ONLY that waiter; surviving callers complete normally.
    cancelA.abort(new Error('caller-3-cancelled'))
    await expect(p3).rejects.toThrow(/caller-3-cancelled/)

    releaseFirst()
    const [r1, r2] = await Promise.all([p1, p2])
    expect(calls).toBe(1)
    expect(r1).toMatchObject({
      available: true,
      summary: 'Shared deduplicated summary.',
      model: 'dedup-v1',
      prompt: 'dedup-v1',
      cached: false,
    })
    expect(r2).toMatchObject({
      available: true,
      summary: 'Shared deduplicated summary.',
      model: 'dedup-v1',
      prompt: 'dedup-v1',
      cached: true,
    })

    // When ALL concurrent waiters abort, the shared upstream provider signal aborts and nothing caches.
    const abortCache = createFileSummaryCache(tempCacheFile())
    let upstreamAborted = false
    const abortWaitAi: AIProvider = {
      name: 'abort-all-ai',
      async *chat(params) {
        await new Promise<void>((_resolve, reject) => {
          params.signal?.addEventListener(
            'abort',
            () => {
              upstreamAborted = true
              reject(params.signal?.reason ?? new Error('aborted'))
            },
            { once: true },
          )
        })
        yield { type: 'text' as const, content: 'Unreachable.' }
        yield { type: 'done' as const, usage: { inputTokens: 1, outputTokens: 1 } }
      },
    }
    const abortSum = createProvider({ aiProvider: abortWaitAi })
    const c1 = new AbortController()
    const c2 = new AbortController()
    const w1 = summarizeCachedStrict(
      { text: 'All cancel prose.', maxWords: 10, signal: c1.signal },
      { cache: abortCache, summarizer: abortSum },
    )
    const w2 = summarizeCachedStrict(
      { text: 'All cancel prose.', maxWords: 10, signal: c2.signal },
      { cache: abortCache, summarizer: abortSum },
    )
    c1.abort()
    await expect(w1).rejects.toThrow()
    expect(upstreamAborted).toBe(false)
    c2.abort()
    await expect(w2).rejects.toThrow()
    expect(upstreamAborted).toBe(true)
    expect(abortCache.entries()).toEqual({})
  })

  it('enforces bounded concurrency, deduplicates duplicates, propagates failures and onFailure logs, and supports offline and cold keyless batch builds', async () => {
    const file = tempCacheFile()
    const cache = createFileSummaryCache(file)

    let active = 0
    let maxActive = 0
    let totalCalls = 0
    const batchAi: AIProvider = {
      name: 'batch-ai',
      async *chat(params) {
        active += 1
        maxActive = Math.max(maxActive, active)
        totalCalls += 1
        const userText = String(params.messages[0]?.content ?? '')
        await new Promise((resolve) => setTimeout(resolve, 20))
        try {
          params.signal?.throwIfAborted()
          if (userText.includes('FAIL_PROVIDER')) {
            yield { type: 'error' as const, message: 'upstream 503 overloaded' }
            return
          }
          if (userText.includes('FRAGMENT_ONLY')) {
            yield { type: 'text' as const, content: 'Cut off mid phrase ending with the' }
            yield {
              type: 'done' as const,
              usage: { inputTokens: 6, outputTokens: 5 },
              provider: { model: 'batch-model-v1' },
            }
            return
          }
          yield { type: 'text' as const, content: `Summary for ${userText.slice(0, 12).trim()}.` }
          yield {
            type: 'done' as const,
            usage: { inputTokens: 10, outputTokens: 6 },
            provider: { model: 'batch-model-v1' },
          }
        } finally {
          active -= 1
        }
      },
    }
    const summarizer = createProvider({ aiProvider: batchAi })
    const loggedFailures: BatchSummaryFailure[] = []

    const results = await summarizeBatchStrict(
      [
        { id: 'sec-1', input: { text: 'Alpha section prose.' } },
        { id: 'sec-1-dup', input: { text: '  Alpha   section prose. ' } },
        { id: 'sec-2', input: { text: 'Beta section prose.' } },
        { id: 'sec-3', input: { text: 'Gamma section prose.' } },
        { id: 'sec-4', input: { text: 'Delta section prose.' } },
        { id: 'sec-fail', input: { text: 'FAIL_PROVIDER section prose.' } },
        { id: 'sec-frag', input: { text: 'FRAGMENT_ONLY section prose.', attempts: 2 } },
      ],
      {
        cache,
        summarizer,
        concurrency: 2,
        defaults: { format: 'tldr', maxWords: 12, maxCharacters: 90 },
        prompt: 'batch-tldr-v1',
        saveCache: true,
        onFailure: (failure) => loggedFailures.push(failure),
      },
    )

    // Concurrency never exceeded 2 and actually ran 2 workers concurrently.
    expect(maxActive).toBe(2)
    // 4 unique valid + 1 provider-error + 2 attempts for fragment = 7 calls (sec-1-dup did NOT add a call!).
    expect(totalCalls).toBe(7)
    expect(Object.keys(results)).toEqual([
      'sec-1',
      'sec-1-dup',
      'sec-2',
      'sec-3',
      'sec-4',
      'sec-fail',
      'sec-frag',
    ])
    expect(results['sec-1']).toMatchObject({
      available: true,
      summary: 'Summary for Alpha sectio.',
      model: 'batch-model-v1',
      prompt: 'batch-tldr-v1',
      cached: false,
    })
    expect(results['sec-1-dup']).toMatchObject({
      available: true,
      summary: 'Summary for Alpha sectio.',
      model: 'batch-model-v1',
      prompt: 'batch-tldr-v1',
      cached: true,
    })
    // Provider failure propagated with error detail and logged via onFailure without halting siblings.
    expect(results['sec-fail']).toMatchObject({
      available: false,
      reason: 'provider-error',
      error: expect.stringContaining('upstream 503 overloaded'),
      cached: false,
    })
    // Rejected fragments are never chopped mid-sentence and never cached.
    expect(results['sec-frag']).toMatchObject({
      available: false,
      reason: 'cap-exceeded',
      cached: false,
    })
    expect(loggedFailures).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: 'sec-fail',
          reason: 'provider-error',
          error: expect.stringContaining('upstream 503 overloaded'),
        }),
        expect.objectContaining({ id: 'sec-frag', reason: 'cap-exceeded' }),
      ]),
    )
    expect(Object.keys(cache.entries())).toHaveLength(4)

    // Single-call onFailure also observes provider errors directly.
    const singleFailures: SummaryFailureInfo[] = []
    const singleErr = await summarizeCachedStrict(
      { text: 'FAIL_PROVIDER single call.', maxWords: 10 },
      { cache, summarizer, onFailure: (f) => singleFailures.push(f) },
    )
    expect(singleErr).toMatchObject({ available: false, reason: 'provider-error' })
    expect(singleFailures).toHaveLength(1)
    expect(singleFailures[0]?.error).toContain('upstream 503 overloaded')

    // Offline reuse against the saved cache makes zero provider calls.
    const callsBeforeOffline = totalCalls
    const reopened = createFileSummaryCache(file)
    const offlineBatch = await summarizeBatchStrict(
      [
        { id: 'sec-1', input: { text: 'Alpha section prose.' } },
        { id: 'sec-unseen', input: { text: 'Never summarized prose.' } },
      ],
      {
        cache: reopened,
        offline: true,
        defaults: { format: 'tldr', maxWords: 12, maxCharacters: 90 },
      },
    )
    expect(totalCalls).toBe(callsBeforeOffline)
    expect(offlineBatch['sec-1']).toMatchObject({
      available: true,
      summary: 'Summary for Alpha sectio.',
      model: 'batch-model-v1',
      prompt: 'batch-tldr-v1',
      cached: true,
    })
    expect(offlineBatch['sec-unseen']).toMatchObject({
      available: false,
      reason: 'offline-cache-miss',
      cached: false,
    })

    // Cold keyless build (`summarizers: []` on an empty cache) returns deterministic provider-missing.
    const coldCache = createFileSummaryCache(tempCacheFile())
    const coldFailures: BatchSummaryFailure[] = []
    const coldBatch = await summarizeBatchStrict(
      [
        { id: 'cold-1', input: { text: 'Cold keyless section one.' } },
        { id: 'cold-2', input: { text: 'Cold keyless section two.' } },
      ],
      {
        cache: coldCache,
        summarizers: [],
        defaults: { format: 'tldr', maxWords: 12 },
        onFailure: (f) => coldFailures.push(f),
      },
    )
    expect(coldBatch['cold-1']).toMatchObject({
      available: false,
      reason: 'provider-missing',
      cached: false,
    })
    expect(coldBatch['cold-2']).toMatchObject({
      available: false,
      reason: 'provider-missing',
      cached: false,
    })
    expect(coldFailures.map((f) => [f.id, f.reason])).toEqual([
      ['cold-1', 'provider-missing'],
      ['cold-2', 'provider-missing'],
    ])

    // Batch validation rejects invalid concurrency and duplicate IDs.
    await expect(
      summarizeBatchStrict([], { cache: coldCache, summarizers: [], concurrency: 0 }),
    ).rejects.toThrow(RangeError)
    await expect(
      summarizeBatchStrict(
        [
          { id: 'dup', input: { text: 'A.' } },
          { id: 'dup', input: { text: 'B.' } },
        ],
        { cache: coldCache, summarizers: [] },
      ),
    ).rejects.toThrow(/Duplicate batch summary item id/)
  })

  it('aborts queued and in-flight batch work cleanly on batch AbortSignal without saving cache', async () => {
    const file = tempCacheFile()
    const cache = createFileSummaryCache(file)
    const controller = new AbortController()
    let started = 0
    const slowAi: AIProvider = {
      name: 'abort-batch-ai',
      async *chat(params) {
        started += 1
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(resolve, 60)
          params.signal?.addEventListener(
            'abort',
            () => {
              clearTimeout(timer)
              reject(params.signal?.reason ?? new Error('batch-aborted'))
            },
            { once: true },
          )
        })
        yield { type: 'text' as const, content: 'Done.' }
        yield { type: 'done' as const, usage: { inputTokens: 1, outputTokens: 1 } }
      },
    }
    const summarizer = createProvider({ aiProvider: slowAi })

    const batchPromise = summarizeBatchStrict(
      [
        { id: 'a', input: { text: 'First item.' } },
        { id: 'b', input: { text: 'Second item.' } },
        { id: 'c', input: { text: 'Third item.' } },
      ],
      {
        cache,
        summarizer,
        concurrency: 1,
        defaults: { format: 'tldr', maxWords: 10 },
        signal: controller.signal,
        saveCache: true,
      },
    )

    setTimeout(() => controller.abort(new Error('stop-batch')), 10)
    await expect(batchPromise).rejects.toThrow(/stop-batch/)
    expect(started).toBe(1)
    expect(cache.entries()).toEqual({})
  })

  it('recovers cleanly from corrupted JSON, malformed root shapes, and malformed cache entries', async () => {
    const cases: Array<{ name: string; content: string }> = [
      { name: 'truncated json', content: '{"version": 1, "entries": {' },
      { name: 'string root', content: '"not-an-object"' },
      { name: 'array entries', content: JSON.stringify({ version: 1, entries: ['bad'] }) },
      {
        name: 'mixed malformed rows',
        content: JSON.stringify({
          version: 1,
          entries: {
            brokenNull: null,
            brokenNumber: 42,
            brokenSummaryType: { summary: 123 },
            validKey: { summary: 'Valid kept summary.', withinCap: true, model: 'kept-v1' },
          },
        }),
      },
    ]

    for (const tc of cases) {
      const f = tempCacheFile()
      writeFileSync(f, tc.content, 'utf8')
      const cache = createFileSummaryCache(f)
      const ai = makeAiProvider(['Recovered summary.'], 'recover-v1', 'recover-vendor')
      const res = await summarizeCachedStrict(
        { text: `Text for ${tc.name}.`, format: 'tldr', maxWords: 10 },
        { cache, summarizer: createProvider({ aiProvider: ai.ai }) },
      )
      expect(res, tc.name).toMatchObject({
        available: true,
        summary: 'Recovered summary.',
        model: 'recover-v1',
        cached: false,
      })
      cache.save()
      const disk = JSON.parse(readFileSync(f, 'utf8')) as {
        version: number
        entries: Record<string, { summary: string }>
      }
      expect(disk.version, tc.name).toBe(1)
      expect(disk.entries[res.key!]?.summary, tc.name).toBe('Recovered summary.')
      if (tc.name === 'mixed malformed rows') {
        expect(disk.entries.validKey?.summary).toBe('Valid kept summary.')
        expect('brokenNull' in disk.entries).toBe(false)
        expect('brokenSummaryType' in disk.entries).toBe(false)
      }
    }
  })

  it('reuses one cache key across transparent decoration and isolates distinct models and validation policies', async () => {
    const file = tempCacheFile()
    const cache = createFileSummaryCache(file)
    const text = 'Shared section about replication epochs and deterministic failover.'
    const input = { text, format: 'tldr' as const, maxWords: 20, maxCharacters: 140 }

    const openaiAi = makeAiProvider(
      ['Explains replication epochs and deterministic failover cleanly.'],
      'gpt-5-mini',
      'openai',
    )
    const base = createProvider({ aiProvider: openaiAi.ai, model: 'gpt-5-mini' })

    // 1. Warm cache via base provider.
    const first = await summarizeCachedStrict(input, { cache, summarizer: base })
    expect(first).toMatchObject({
      available: true,
      cached: false,
      model: 'gpt-5-mini',
    })
    expect(openaiAi.calls).toBe(1)

    // 2. Transparent decoration (custom name, telemetry hook, adjusted maxAttempts) MUST hit
    //    the exact same cache key with zero duplicate entries and zero extra AI calls.
    const observed: string[] = []
    const decorated = decorateSummarizer(base, {
      name: 'patient-summarizer',
      maxAttempts: 6,
      summarize: (req, next) => {
        observed.push(req.text)
        return next(req)
      },
    })
    const second = await summarizeCachedStrict(input, { cache, summarizer: decorated })
    expect(second).toMatchObject({
      available: true,
      cached: true,
      key: first.key,
      model: 'gpt-5-mini',
    })
    expect(openaiAi.calls).toBe(1)
    expect(observed).toEqual([])
    expect(Object.keys(cache.entries())).toHaveLength(1)

    // 3. Manual wrapper linked via inheritSummarizerIdentity also reuses the exact same key.
    const linked = inheritSummarizerIdentity(
      { name: 'custom-linked', summarize: (req) => base.summarize({ ...req, attempts: 5 }) },
      base,
    )
    const third = await summarizeCachedStrict(input, { cache, summarizer: linked })
    expect(third).toMatchObject({ available: true, cached: true, key: first.key })
    expect(Object.keys(cache.entries())).toHaveLength(1)

    // 4. Distinct model override creates a separate isolated cache entry.
    const modelB = makeAiProvider(['Model B concise summary.'], 'gpt-5-nano', 'openai')
    const baseModelB = createProvider({ aiProvider: modelB.ai, model: 'gpt-5-nano' })
    const resModelB = await summarizeCachedStrict(input, { cache, summarizer: baseModelB })
    expect(resModelB).toMatchObject({ available: true, cached: false, model: 'gpt-5-nano' })
    expect(resModelB.key).not.toBe(first.key)
    expect(Object.keys(cache.entries())).toHaveLength(2)

    // 5. Distinct named policies stay isolated from the default key and from each other.
    const policyA = withSummaryPolicy(
      createProvider({
        aiProvider: makeAiProvider(['Policy A summary text.'], 'gpt-5-mini', 'openai').ai,
        model: 'gpt-5-mini',
      }),
      { id: 'policy-a', validate: (s) => s.includes('Policy A') },
    )
    const policyB = withSummaryPolicy(
      createProvider({
        aiProvider: makeAiProvider(['Policy B summary text.'], 'gpt-5-mini', 'openai').ai,
        model: 'gpt-5-mini',
      }),
      { id: 'policy-b', validate: (s) => s.includes('Policy B') },
    )
    const resPolicyA = await summarizeCachedStrict(input, { cache, summarizer: policyA })
    const resPolicyB = await summarizeCachedStrict(input, { cache, summarizer: policyB })
    expect(resPolicyA).toMatchObject({
      available: true,
      cached: false,
      summary: 'Policy A summary text.',
    })
    expect(resPolicyB).toMatchObject({
      available: true,
      cached: false,
      summary: 'Policy B summary text.',
    })
    expect(new Set([first.key, resModelB.key, resPolicyA.key, resPolicyB.key]).size).toBe(4)

    // Offline keyless lookup with policyId: 'policy-a' hits ONLY policy A's entry cleanly.
    const offlinePolicyA = await summarizeCachedStrict(input, {
      cache,
      summarizers: [],
      policyId: 'policy-a',
    })
    expect(offlinePolicyA).toMatchObject({
      available: true,
      cached: true,
      summary: 'Policy A summary text.',
    })

    // Offline keyless lookup without policyId stays fail-closed when multiple distinct policies disagree.
    const offlineAmbiguous = await summarizeCachedStrict(input, {
      cache,
      summarizers: [],
    })
    expect(offlineAmbiguous).toMatchObject({
      available: false,
      reason: 'provider-missing',
      cached: false,
    })

    // Offline keyless lookup without policyId hits a UNIQUE validated cached entry written by a provider
    // that configured policyId on createProvider/withSummaryPolicy (common when keyless builds pass summarizers: []).
    const singlePolicyCache = createFileSummaryCache(tempCacheFile())
    const singlePolicyAi = makeAiProvider(
      ['Unique provider policy summary sentence.'],
      'deepseek-flash',
      'deepseek',
    )
    const singlePolicyProvider = createProvider({
      aiProvider: singlePolicyAi.ai,
      model: 'deepseek-flash',
      policyId: 'provider-only-policy-v1',
    })
    const seededSingle = await summarizeCachedStrict(input, {
      cache: singlePolicyCache,
      summarizer: singlePolicyProvider,
      prompt: 'One complete sentence.',
    })
    expect(seededSingle).toMatchObject({
      available: true,
      cached: false,
      summary: 'Unique provider policy summary sentence.',
    })
    const keylessSingleHit = await summarizeCachedStrict(input, {
      cache: singlePolicyCache,
      summarizers: [],
      validateSummary: (s) => s.endsWith('.'),
      prompt: 'One complete sentence.',
    })
    expect(keylessSingleHit).toMatchObject({
      available: true,
      cached: true,
      model: 'deepseek-flash',
      summary: 'Unique provider policy summary sentence.',
    })

    // Explicit wrong policyId still stays strictly isolated even when only one entry exists.
    const wrongPolicyMiss = await summarizeCachedStrict(input, {
      cache: singlePolicyCache,
      summarizers: [],
      policyId: 'other-policy-v2',
    })
    expect(wrongPolicyMiss).toMatchObject({
      available: false,
      reason: 'provider-missing',
      cached: false,
    })
  })

  it('rejects and regenerates invalid cached rows under validateSummary and never returns rejected content as accepted', async () => {
    const file = tempCacheFile()
    const cache = createFileSummaryCache(file)
    const text = 'Section explaining subscription options and support guidance.'
    const input = { text, format: 'tldr' as const, maxWords: 25, maxCharacters: 160 }

    // Seed an entry that passes caps but violates the caller's custom validation policy.
    const initialAi = makeAiProvider(['TBD placeholder summary.'], 'gpt-5-mini', 'openai')
    const baseInitial = createProvider({ aiProvider: initialAi.ai, model: 'gpt-5-mini' })
    const seeded = await summarizeCachedStrict(input, { cache, summarizer: baseInitial })
    expect(seeded).toMatchObject({
      available: true,
      summary: 'TBD placeholder summary.',
      cached: false,
    })

    const noPlaceholder = (s: string) =>
      !s.includes('TBD') ? true : 'Placeholders are not publishable.'

    // 1. Offline lookup with validateSummary rejects the invalid cached row (never returns it).
    const offlineRejected = await summarizeCachedStrict(input, {
      cache,
      summarizers: [],
      validateSummary: noPlaceholder,
    })
    expect(offlineRejected).toMatchObject({
      available: false,
      reason: 'provider-missing',
      cached: false,
    })

    // 2. Online lookup with validateSummary rejects the invalid cached row and regenerates
    //    into the SAME cache key, preserving valid grammatical endings like "...when you can.".
    const regenAi = makeAiProvider(
      [
        'Still contains TBD placeholder.',
        'Support the project with a subscription or premium license when you can.',
      ],
      'gpt-5-mini',
      'openai',
    )
    const regenProvider = withSummaryPolicy(
      createProvider({ aiProvider: regenAi.ai, model: 'gpt-5-mini' }),
      { maxAttempts: 3, validate: noPlaceholder },
    )
    const regenerated = await summarizeCachedStrict(input, {
      cache,
      summarizer: regenProvider,
    })
    expect(regenAi.calls).toBe(2)
    expect(regenerated).toMatchObject({
      available: true,
      cached: false,
      key: seeded.key,
      summary: 'Support the project with a subscription or premium license when you can.',
    })
    // Invalid cached row was overwritten in place (no duplicate key created).
    expect(Object.keys(cache.entries())).toHaveLength(1)
    expect(cache.get(seeded.key!)?.summary).toBe(
      'Support the project with a subscription or premium license when you can.',
    )

    // 3. Subsequent read with the same policy serves the regenerated valid cache entry.
    const warmHit = await summarizeCachedStrict(input, {
      cache,
      summarizer: regenProvider,
    })
    expect(regenAi.calls).toBe(2)
    expect(warmHit).toMatchObject({
      available: true,
      cached: true,
      key: seeded.key,
      summary: 'Support the project with a subscription or premium license when you can.',
    })

    // 4. Exhausted rejections under summarizeCached (non-strict) ALSO never return rejected
    //    content as accepted (withinCap: true) and never overwrite the cache with invalid text.
    const badCache = createFileSummaryCache(tempCacheFile())
    const alwaysBadAi = makeAiProvider(['TBD always invalid.'], 'gpt-5-mini', 'openai')
    const alwaysBad = withSummaryPolicy(
      createProvider({ aiProvider: alwaysBadAi.ai, model: 'gpt-5-mini' }),
      { maxAttempts: 2, validate: noPlaceholder },
    )
    const rejectedCached = await summarizeCached(
      { ...input, onCapFailure: 'empty' },
      { cache: badCache, summarizer: alwaysBad },
    )
    expect(rejectedCached).toMatchObject({
      summary: '',
      withinCap: false,
      cached: false,
    })
    expect(badCache.entries()).toEqual({})
  })

  it('supports warm and cold keyless builds with createFileSummaryCache while rejecting intentionally malformed outputs under onProviderError: throw', async () => {
    const cachePath = tempCacheFile()
    const item = {
      id: 'sec-cache',
      input: {
        text: 'Storage replicas checkpoint snapshots across zones to preserve durability during failover.',
        format: 'tldr' as const,
        maxWords: 12,
        maxCharacters: 90,
        sentences: 1,
        attempts: 2,
      },
    }

    // 1. Cold keyless build (summarizers: []) returns provider-missing without throwing under onProviderError: 'throw'.
    const coldCache = createFileSummaryCache(cachePath)
    const cold = await createPublishedSummaries([item], {
      cache: coldCache,
      summarizers: [],
      prompt: 'section-tldr-v1',
      requireMetadata: true,
      onProviderError: 'throw',
    })
    expect(cold.items[0]).toMatchObject({
      id: 'sec-cache',
      available: false,
      cached: false,
      reason: 'provider-missing',
    })

    // 2. Intentionally malformed provider output is never cached and throws under onProviderError: 'throw'.
    const malformedAi = makeAiProvider(
      ['Incomplete fragment without terminal punctuation'],
      'bad-model-v1',
      'openai',
    )
    const malformedSummarizer = createProvider({ aiProvider: malformedAi.ai, maxAttempts: 2 })
    await expect(
      createPublishedSummaries([item], {
        cache: coldCache,
        summarizers: [malformedSummarizer],
        prompt: 'section-tldr-v1',
        requireMetadata: true,
        onProviderError: 'throw',
      }),
    ).rejects.toBeInstanceOf(PublishedSummaryProviderError)
    expect(coldCache.entries()).toEqual({})

    // 3. Valid provider output persists to disk and serves warm keyless rebuilds offline with summarizers: [].
    const goodAi = makeAiProvider(
      ['Replicas checkpoint snapshots across zones for durable failover.'],
      'good-model-v1',
      'openai',
    )
    const goodSummarizer = createProvider({ aiProvider: goodAi.ai, maxAttempts: 2 })
    const seeded = await createPublishedSummaries([item], {
      cache: coldCache,
      summarizers: [goodSummarizer],
      prompt: 'section-tldr-v1',
      requireMetadata: true,
      saveCache: true,
      onProviderError: 'throw',
    })
    expect(seeded.items[0]).toMatchObject({
      available: true,
      cached: false,
      model: 'good-model-v1',
      prompt: 'section-tldr-v1',
    })

    const warm = await createPublishedSummaries([item], {
      cache: createFileSummaryCache(cachePath),
      summarizers: [],
      prompt: 'section-tldr-v1',
      requireMetadata: true,
      onProviderError: 'throw',
    })
    expect(warm.items[0]).toMatchObject({
      available: true,
      cached: true,
      model: 'good-model-v1',
      summary: 'Replicas checkpoint snapshots across zones for durable failover.',
    })
  })

  it('Wave 35 C3: verifies transport isolation of input.text, input.focus, options.prompt, result.prompt, retries, warm cache hits, and changed focus', async () => {
    const SOURCE_TEXT_SENTINEL =
      'SOURCE_TEXT_SENTINEL_713: Storage nodes rotate encrypted snapshots every six hours.'
    const FOCUS_SENTINEL_A = 'FOCUS_SENTINEL_ALPHA: encryption key rotation'
    const FOCUS_SENTINEL_B = 'FOCUS_SENTINEL_BETA: recovery time objectives'
    const PROVENANCE_PROMPT_1 = 'PROVENANCE_PROMPT_SENTINEL_V1: section-tldr-v1'
    const PROVENANCE_PROMPT_2 = 'PROVENANCE_PROMPT_SENTINEL_V2: section-tldr-v2'

    const capturedCalls: Array<{
      system?: string
      messages: Array<{ role: string; content: unknown }>
    }> = []
    let replyIndex = 0
    const scriptedReplies = [
      'This initial summary candidate intentionally runs far past the strict eight word ceiling to force a retry.',
      'Nodes rotate encrypted snapshots every six hours.',
      'Six-hour snapshot rotation bounds recovery time cleanly.',
    ]
    const spyAi: AIProvider = {
      name: 'transport-spy',
      async *chat(params) {
        capturedCalls.push(
          structuredClone({
            system: params.system,
            messages: params.messages,
          }),
        )
        const content = scriptedReplies[Math.min(replyIndex++, scriptedReplies.length - 1)]!
        yield { type: 'text' as const, content }
        yield {
          type: 'done' as const,
          usage: { inputTokens: 12, outputTokens: 6 },
          provider: { model: 'spy-model-v1' },
        }
      },
    }

    const cache = createFileSummaryCache(tempCacheFile())
    const summarizer = createProvider({ aiProvider: spyAi, model: 'spy-model-v1' })

    // 1. Fresh capped request with retry: input.text -> params.messages[0], input.focus -> params.system,
    //    options.prompt -> provenance metadata only (never in params.messages or params.system).
    const first = await summarizeCachedStrict(
      {
        text: SOURCE_TEXT_SENTINEL,
        focus: FOCUS_SENTINEL_A,
        format: 'tldr',
        maxWords: 8,
        maxCharacters: 80,
        sentences: 1,
        attempts: 3,
      },
      { cache, summarizer, prompt: PROVENANCE_PROMPT_1 },
    )

    expect(first).toMatchObject({
      available: true,
      cached: false,
      attempts: 2,
      summary: 'Nodes rotate encrypted snapshots every six hours.',
      model: 'spy-model-v1',
      prompt: PROVENANCE_PROMPT_1,
    })
    expect(capturedCalls).toHaveLength(2)
    expect(capturedCalls[0]!.messages).toEqual([{ role: 'user', content: SOURCE_TEXT_SENTINEL }])
    expect(capturedCalls[0]!.system).toContain(`Focus on: ${FOCUS_SENTINEL_A}`)
    expect(capturedCalls[0]!.system).not.toContain(PROVENANCE_PROMPT_1)
    expect(capturedCalls[0]!.system).not.toContain(SOURCE_TEXT_SENTINEL)
    expect(JSON.stringify(capturedCalls[0]!.messages)).not.toContain(PROVENANCE_PROMPT_1)
    expect(JSON.stringify(capturedCalls[0]!.messages)).not.toContain(FOCUS_SENTINEL_A)

    // Retry attempt keeps system intact, appends assistant + user feedback, and still never sends options.prompt.
    expect(capturedCalls[1]!.system).toBe(capturedCalls[0]!.system)
    expect(capturedCalls[1]!.messages).toHaveLength(3)
    expect(capturedCalls[1]!.messages[0]).toEqual({ role: 'user', content: SOURCE_TEXT_SENTINEL })
    expect(capturedCalls[1]!.messages[1]!.role).toBe('assistant')
    expect(capturedCalls[1]!.messages[2]!.role).toBe('user')
    expect(String(capturedCalls[1]!.messages[2]!.content)).toContain('at most 8 words')
    expect(JSON.stringify(capturedCalls[1]!)).not.toContain(PROVENANCE_PROMPT_1)

    // 2. Warm cache hit with DIFFERENT options.prompt: zero upstream calls and historical prompt preserved.
    const warmHit = await summarizeCachedStrict(
      {
        text: SOURCE_TEXT_SENTINEL,
        focus: FOCUS_SENTINEL_A,
        format: 'tldr',
        maxWords: 8,
        maxCharacters: 80,
        sentences: 1,
      },
      { cache, summarizer, prompt: PROVENANCE_PROMPT_2 },
    )
    expect(capturedCalls).toHaveLength(2)
    expect(warmHit).toMatchObject({
      available: true,
      cached: true,
      key: first.key,
      summary: 'Nodes rotate encrypted snapshots every six hours.',
      model: 'spy-model-v1',
      prompt: PROVENANCE_PROMPT_1,
    })

    // 3. Changing input.focus changes both summaryKey and summaryContentKey, triggers a cache miss,
    //    sends the new focus in params.system, and falls back to provider result.prompt when options.prompt is omitted.
    const keyFocusA = summaryKey({
      text: SOURCE_TEXT_SENTINEL,
      focus: FOCUS_SENTINEL_A,
      format: 'tldr',
      maxWords: 8,
      maxCharacters: 80,
      sentences: 1,
      model: 'spy-model-v1',
      provider: 'transport-spy',
    })
    const keyFocusB = summaryKey({
      text: SOURCE_TEXT_SENTINEL,
      focus: FOCUS_SENTINEL_B,
      format: 'tldr',
      maxWords: 8,
      maxCharacters: 80,
      sentences: 1,
      model: 'spy-model-v1',
      provider: 'transport-spy',
    })
    expect(keyFocusB).not.toBe(keyFocusA)
    expect(
      summaryContentKey({
        text: SOURCE_TEXT_SENTINEL,
        focus: FOCUS_SENTINEL_B,
        format: 'tldr',
        maxWords: 8,
        maxCharacters: 80,
        sentences: 1,
      }),
    ).not.toBe(
      summaryContentKey({
        text: SOURCE_TEXT_SENTINEL,
        focus: FOCUS_SENTINEL_A,
        format: 'tldr',
        maxWords: 8,
        maxCharacters: 80,
        sentences: 1,
      }),
    )

    const changedFocus = await summarizeCachedStrict(
      {
        text: SOURCE_TEXT_SENTINEL,
        focus: FOCUS_SENTINEL_B,
        format: 'tldr',
        maxWords: 8,
        maxCharacters: 80,
        sentences: 1,
      },
      { cache, summarizer },
    )
    expect(capturedCalls).toHaveLength(3)
    expect(capturedCalls[2]!.messages).toEqual([{ role: 'user', content: SOURCE_TEXT_SENTINEL }])
    expect(capturedCalls[2]!.system).toContain(`Focus on: ${FOCUS_SENTINEL_B}`)
    expect(capturedCalls[2]!.system).not.toContain(FOCUS_SENTINEL_A)
    expect(changedFocus).toMatchObject({
      available: true,
      cached: false,
      key: keyFocusB,
      summary: 'Six-hour snapshot rotation bounds recovery time cleanly.',
      prompt: capturedCalls[2]!.system,
    })

    // 4. Uncapped summarizeCached also isolates options.prompt from transport and caches by focus.
    const uncappedCalls: Array<{
      system?: string
      messages: Array<{ role: string; content: unknown }>
    }> = []
    const uncappedAi: AIProvider = {
      name: 'uncapped-spy',
      async *chat(params) {
        uncappedCalls.push(structuredClone({ system: params.system, messages: params.messages }))
        yield { type: 'text' as const, content: 'Uncapped summary output.' }
        yield {
          type: 'done' as const,
          usage: { inputTokens: 8, outputTokens: 4 },
          provider: { model: 'uncapped-v1' },
        }
      },
    }
    const uncappedCache = createFileSummaryCache(tempCacheFile())
    const uncappedSummarizer = createProvider({ aiProvider: uncappedAi, model: 'uncapped-v1' })
    const uncappedRes = await summarizeCached(
      { text: SOURCE_TEXT_SENTINEL, focus: FOCUS_SENTINEL_A, format: 'paragraph' },
      { cache: uncappedCache, summarizer: uncappedSummarizer, prompt: PROVENANCE_PROMPT_1 },
    )
    expect(uncappedCalls).toHaveLength(1)
    expect(uncappedCalls[0]!.messages).toEqual([{ role: 'user', content: SOURCE_TEXT_SENTINEL }])
    expect(uncappedCalls[0]!.system).toContain(`Focus on: ${FOCUS_SENTINEL_A}`)
    expect(uncappedCalls[0]!.system).not.toContain(PROVENANCE_PROMPT_1)
    expect(uncappedRes).toMatchObject({
      summary: 'Uncapped summary output.',
      cached: false,
      prompt: PROVENANCE_PROMPT_1,
    })
  })

  it('resolves unique specific-provider offline cache hit when a thin wrapper also cached under generic llm for the same model and policy', async () => {
    const cache = createFileSummaryCache(tempCacheFile())
    const input = { text: 'Wrapped provider section body.', format: 'tldr' as const, maxWords: 12 }
    const contentKey = summaryContentKey(input)

    // 1. Direct provider wrote under specific vendor identity ('deepseek') + model ('deepseek-flash'),
    //    then a thin caller wrapper copying `name: 'llm'` wrote a second entry for the same model/policy.
    cache.set(summaryKey({ ...input, model: 'deepseek-flash', provider: 'deepseek' }), {
      summary: 'Direct vendor summary for section.',
      withinCap: true,
      model: 'deepseek-flash',
      provider: 'deepseek',
      prompt: 'section-tldr',
      contentKey,
    })
    cache.set(summaryKey({ ...input, model: 'deepseek-flash', provider: 'llm' }), {
      summary: 'Thin wrapper summary for section.',
      withinCap: true,
      model: 'deepseek-flash',
      provider: 'llm',
      prompt: 'section-tldr',
      contentKey,
    })

    const hit = await summarizeCachedStrict(input, { cache, summarizers: [] })
    expect(hit).toMatchObject({
      available: true,
      cached: true,
      summary: 'Direct vendor summary for section.',
      model: 'deepseek-flash',
      prompt: 'section-tldr',
    })

    // 2. Two distinct named vendors for the same model remain strictly ambiguous (fail-closed).
    const twoVendorCache = createFileSummaryCache(tempCacheFile())
    twoVendorCache.set(summaryKey({ ...input, model: 'shared-model', provider: 'alpha' }), {
      summary: 'Alpha vendor summary.',
      withinCap: true,
      model: 'shared-model',
      provider: 'alpha',
      contentKey,
    })
    twoVendorCache.set(summaryKey({ ...input, model: 'shared-model', provider: 'beta' }), {
      summary: 'Beta vendor summary.',
      withinCap: true,
      model: 'shared-model',
      provider: 'beta',
      contentKey,
    })
    const twoVendorRes = await summarizeCachedStrict(input, {
      cache: twoVendorCache,
      summarizers: [],
    })
    expect(twoVendorRes).toMatchObject({
      available: false,
      reason: 'provider-missing',
      cached: false,
    })
  })

  it('W37-08: enforces full response matrix x warm/cold/offline/mixed batches, blocks ineligible cache admission, rejects polluted cache rows, and keeps one cache entry across chained wrappers', async () => {
    const defaults = { format: 'tldr' as const, maxWords: 10, maxCharacters: 90, sentences: 1 }

    // 1. Matrix of ineligible provider outcomes under requireMetadata: true MUST NEVER write to cache.
    const matrixCases: Array<{
      id: string
      expectedReason: string
      provider: AISummarizationProvider
    }> = [
      {
        id: 'empty-res',
        expectedReason: 'invalid-output',
        provider: {
          name: 'p-empty',
          summarize: async () => ({ summary: '   ', withinCap: true, model: 'm1', prompt: 'p1' }),
        },
      },
      {
        id: 'thrown-res',
        expectedReason: 'provider-error',
        provider: {
          name: 'p-throw',
          summarize: async () => {
            throw new Error('HTTP 503 overloaded')
          },
        },
      },
      {
        id: 'overcap-res',
        expectedReason: 'cap-exceeded',
        provider: {
          name: 'p-overcap',
          summarize: async () => ({
            summary: 'One two three four five six seven eight nine ten eleven twelve words.',
            withinCap: true,
            model: 'm1',
            prompt: 'p1',
          }),
        },
      },
      {
        id: 'fragment-res',
        expectedReason: 'invalid-output',
        provider: {
          name: 'p-fragment',
          summarize: async () => ({
            summary: 'Incomplete fragment without terminal stop',
            withinCap: true,
            model: 'm1',
            prompt: 'p1',
          }),
        },
      },
      {
        id: 'missing-model-res',
        expectedReason: 'missing-metadata',
        provider: {
          name: 'p-no-model',
          summarize: async () => ({
            summary: 'Valid concise summary.',
            withinCap: true,
            prompt: 'p1',
          }),
        },
      },
      {
        id: 'placeholder-unknown-res',
        expectedReason: 'missing-metadata',
        provider: {
          name: 'p-unknown-model',
          summarize: async () => ({
            summary: 'Valid concise summary.',
            withinCap: true,
            model: 'unknown',
            prompt: 'p1',
          }),
        },
      },
      {
        id: 'placeholder-na-res',
        expectedReason: 'missing-metadata',
        provider: {
          name: 'p-na-model',
          summarize: async () => ({
            summary: 'Valid concise summary.',
            withinCap: true,
            model: 'n/a',
            prompt: 'p1',
          }),
        },
      },
      {
        id: 'missing-prompt-res',
        expectedReason: 'missing-metadata',
        provider: {
          name: 'p-no-prompt',
          summarize: async () => ({
            summary: 'Valid concise summary.',
            withinCap: true,
            model: 'real-model-v1',
          }),
        },
      },
    ]

    for (const tc of matrixCases) {
      const cache = createFileSummaryCache(tempCacheFile())
      const res = await summarizeCachedStrict(
        { text: `Section prose for ${tc.id}.`, ...defaults },
        { cache, summarizer: tc.provider, requireMetadata: true },
      )
      expect(res.available, tc.id).toBe(false)
      if (!res.available) {
        expect(res.reason, tc.id).toBe(tc.expectedReason)
      }
      expect(cache.entries(), `${tc.id} must not admit ineligible row to cache`).toEqual({})
    }

    // 2. Canceled AbortSignal rejects immediately without admitting anything to cache.
    const cancelCache = createFileSummaryCache(tempCacheFile())
    const ac = new AbortController()
    ac.abort(new Error('user canceled'))
    await expect(
      summarizeCachedStrict(
        { text: 'Canceled section prose.', ...defaults, signal: ac.signal },
        {
          cache: cancelCache,
          summarizer: {
            name: 'never',
            summarize: async () => ({
              summary: 'Should never cache.',
              withinCap: true,
              model: 'm1',
              prompt: 'p1',
            }),
          },
          requireMetadata: true,
        },
      ),
    ).rejects.toThrow()
    expect(cancelCache.entries()).toEqual({})

    // 3. Polluted cache entries lacking model, using placeholder model ('unknown'/'n/a'), or lacking prompt
    //    are REJECTED on offline/keyless reads AND trigger regeneration online!
    const pollutedSeeds: Array<{ label: string; row: Record<string, unknown> }> = [
      {
        label: 'missing-model',
        row: { summary: 'Polluted no model.', withinCap: true, prompt: 'p1', provider: 'openai' },
      },
      {
        label: 'placeholder-unknown',
        row: {
          summary: 'Polluted unknown model.',
          withinCap: true,
          model: 'unknown',
          prompt: 'p1',
          provider: 'openai',
        },
      },
      {
        label: 'placeholder-na',
        row: {
          summary: 'Polluted n/a model.',
          withinCap: true,
          model: 'n/a',
          prompt: 'p1',
          provider: 'openai',
        },
      },
      {
        label: 'missing-prompt',
        row: {
          summary: 'Polluted no prompt.',
          withinCap: true,
          model: 'gpt-5-mini',
          provider: 'openai',
        },
      },
    ]

    for (const seed of pollutedSeeds) {
      const f = tempCacheFile()
      const input = { text: `Polluted case ${seed.label}.`, ...defaults }
      const exactKey = summaryKey({ ...input, model: 'gpt-5-mini', provider: 'openai' })
      writeFileSync(
        f,
        JSON.stringify({
          version: 1,
          entries: {
            [exactKey]: { ...seed.row, contentKey: summaryContentKey(input) },
          },
        }),
        'utf8',
      )

      // Offline read rejects polluted cache row.
      const offlineRes = await summarizeCachedStrict(input, {
        cache: createFileSummaryCache(f),
        offline: true,
        requireMetadata: true,
      })
      expect(offlineRes, `offline ${seed.label}`).toMatchObject({
        available: false,
        reason: 'offline-cache-miss',
        cached: false,
      })

      // Keyless empty summarizers: [] read also rejects polluted cache row.
      const keylessRes = await summarizeCachedStrict(input, {
        cache: createFileSummaryCache(f),
        summarizers: [],
        requireMetadata: true,
      })
      expect(keylessRes, `keyless ${seed.label}`).toMatchObject({
        available: false,
        reason: 'provider-missing',
        cached: false,
      })

      // Online read rejects polluted cache row and regenerates clean row in place!
      const freshAi = makeAiProvider(['Fresh valid regenerated summary.'], 'gpt-5-mini', 'openai')
      const onlineCache = createFileSummaryCache(f)
      const regenRes = await summarizeCachedStrict(input, {
        cache: onlineCache,
        summarizer: createProvider({ aiProvider: freshAi.ai, model: 'gpt-5-mini' }),
        prompt: 'section-tldr-v2',
        requireMetadata: true,
      })
      expect(freshAi.calls, `regen ${seed.label}`).toBe(1)
      expect(regenRes, `regen ${seed.label}`).toMatchObject({
        available: true,
        cached: false,
        summary: 'Fresh valid regenerated summary.',
        model: 'gpt-5-mini',
        prompt: 'section-tldr-v2',
      })
    }

    // 4. Mixed-failure batch (warm hit + valid cold + missing-metadata + thrown + over-cap)
    //    persists ONLY valid rows and leaves cache clean.
    const batchFile = tempCacheFile()
    const warmText = 'Already warmed section prose.'
    const validColdText = 'Fresh cold valid section prose.'
    const noMetaText = 'Cold section missing model metadata.'
    const failText = 'Cold section throwing error.'
    const overCapText = 'Cold section over cap.'

    const batchCache = createFileSummaryCache(batchFile)
    const warmKey = summaryKey({ text: warmText, ...defaults, model: 'real-v1', provider: 'mix' })
    batchCache.set(warmKey, {
      summary: 'Warm cached summary.',
      withinCap: true,
      model: 'real-v1',
      provider: 'mix',
      prompt: 'batch-p1',
      contentKey: summaryContentKey({ text: warmText, ...defaults }),
    })

    const mixProvider: AISummarizationProvider = {
      name: 'mix',
      summarize: async (inp) => {
        if (inp.text === failText) throw new Error('boom')
        if (inp.text === noMetaText) {
          return {
            summary: 'No model here.',
            withinCap: true,
            model: 'unknown',
            prompt: 'batch-p1',
          }
        }
        if (inp.text === overCapText) {
          return {
            summary: 'One two three four five six seven eight nine ten eleven twelve.',
            withinCap: true,
            model: 'real-v1',
            prompt: 'batch-p1',
          }
        }
        return {
          summary: 'Fresh cold summary.',
          withinCap: true,
          model: 'real-v1',
          prompt: 'batch-p1',
        }
      },
    }
    const batchRes = await summarizeBatchStrict(
      [
        { id: 'warm', input: { text: warmText, model: 'real-v1' } },
        { id: 'cold-ok', input: { text: validColdText, model: 'real-v1' } },
        { id: 'cold-nometa', input: { text: noMetaText } },
        { id: 'cold-throw', input: { text: failText, model: 'real-v1' } },
        { id: 'cold-overcap', input: { text: overCapText, model: 'real-v1' } },
      ],
      {
        cache: batchCache,
        summarizer: mixProvider,
        defaults,
        requireMetadata: true,
        saveCache: true,
      },
    )
    expect(batchRes.warm).toMatchObject({ available: true, cached: true })
    expect(batchRes['cold-ok']).toMatchObject({ available: true, cached: false, model: 'real-v1' })
    expect(batchRes['cold-nometa']).toMatchObject({ available: false, reason: 'missing-metadata' })
    expect(batchRes['cold-throw']).toMatchObject({ available: false, reason: 'provider-error' })
    expect(batchRes['cold-overcap']).toMatchObject({ available: false, reason: 'cap-exceeded' })
    // Cache holds ONLY the 2 valid rows (warm + cold-ok); zero ineligible entries persisted!
    expect(Object.keys(createFileSummaryCache(batchFile).entries())).toHaveLength(2)

    // 5. Chained decorateSummarizer + withSummaryPolicy + inheritSummarizerIdentity produce ONE cache entry.
    const chainCache = createFileSummaryCache(tempCacheFile())
    const chainAi = makeAiProvider(['Single shared cached summary.'], 'gpt-5-mini', 'openai')
    const base = createProvider({ aiProvider: chainAi.ai, model: 'gpt-5-mini' })
    const dec = decorateSummarizer(base, { name: 'dec-1', maxAttempts: 4 })
    const pol = withSummaryPolicy(dec, { validate: (s) => !s.includes('TBD') })
    const inh = inheritSummarizerIdentity(
      { name: 'inh-1', summarize: (req) => pol.summarize(req) },
      pol,
    )
    const chainInput = { text: 'Chained identity prose.', ...defaults }
    const r1 = await summarizeCachedStrict(chainInput, {
      cache: chainCache,
      summarizer: base,
      prompt: 'p1',
      requireMetadata: true,
    })
    const r2 = await summarizeCachedStrict(chainInput, {
      cache: chainCache,
      summarizer: dec,
      prompt: 'p1',
      requireMetadata: true,
    })
    const r3 = await summarizeCachedStrict(chainInput, {
      cache: chainCache,
      summarizer: pol,
      prompt: 'p1',
      requireMetadata: true,
    })
    const r4 = await summarizeCachedStrict(chainInput, {
      cache: chainCache,
      summarizer: inh,
      prompt: 'p1',
      requireMetadata: true,
    })
    expect(chainAi.calls).toBe(1)
    expect(r1.available && r2.available && r3.available && r4.available).toBe(true)
    expect(new Set([r1.key, r2.key, r3.key, r4.key]).size).toBe(1)
    expect(Object.keys(chainCache.entries())).toHaveLength(1)

    // 6. Explicit method: 'extractive' round-trips cleanly through cache read/write.
    const methodCache = createFileSummaryCache(tempCacheFile())
    const extProvider: AISummarizationProvider = {
      name: 'ext-provider',
      summarize: async () => ({
        summary: 'Extractive lead sentence.',
        withinCap: true,
        model: 'ext-v1',
        prompt: 'extract-1',
        method: 'extractive',
      }),
    }
    const extCold = await summarizeCachedStrict(
      { text: 'Extractive cache roundtrip text.', ...defaults },
      { cache: methodCache, summarizer: extProvider, requireMetadata: true },
    )
    expect(extCold).toMatchObject({ available: true, cached: false, method: 'extractive' })
    const extWarm = await summarizeCachedStrict(
      { text: 'Extractive cache roundtrip text.', ...defaults },
      { cache: methodCache, summarizers: [], requireMetadata: true },
    )
    expect(extWarm).toMatchObject({ available: true, cached: true, method: 'extractive' })
  })

  it('enforces requireMetadata on summarizeCached warm/offline reads and fresh writes, keeps depth-20 wrapper cache identity, and passes cached policyId to validateSummary', async () => {
    const defaults = { format: 'tldr' as const, maxWords: 12 }
    const input = { text: 'Summarize cached metadata enforcement text.', ...defaults }

    // 1. Polluted warm cache rows (placeholder model or missing prompt) are rejected when requireMetadata: true.
    for (const [label, row] of [
      [
        'placeholder-unknown',
        { summary: 'Cached bad model.', withinCap: true, model: 'unknown', prompt: 'p1' },
      ],
      [
        'placeholder-na',
        { summary: 'Cached n/a model.', withinCap: true, model: 'n/a', prompt: 'p1' },
      ],
      ['missing-prompt', { summary: 'Cached no prompt.', withinCap: true, model: 'real-v1' }],
    ] as const) {
      const f = tempCacheFile()
      const exactKey = summaryKey({ ...input, model: 'real-v1', provider: 'p-meta' })
      writeFileSync(
        f,
        JSON.stringify({
          version: 1,
          entries: {
            [exactKey]: { ...row, provider: 'p-meta', contentKey: summaryContentKey(input) },
          },
        }),
        'utf8',
      )

      const offlineMiss = await summarizeCached(input, {
        cache: createFileSummaryCache(f),
        offline: true,
        requireMetadata: true,
      })
      expect(offlineMiss.cached, `offline ${label}`).toBe(false)
      expect(offlineMiss.summary, `offline ${label}`).toBe('')
    }

    // 2. Fresh summarizeCached with requireMetadata: true rejects placeholder model / missing prompt,
    //    writes NOTHING to cache, and falls through to a valid fallback summarizer.
    const cache = createFileSummaryCache(tempCacheFile())
    const badMetaProvider: AISummarizationProvider = {
      name: 'bad-meta',
      summarize: async () => ({
        summary: 'Bad metadata summary.',
        withinCap: true,
        model: 'unknown',
      }),
    }
    const onlyBad = await summarizeCached(input, {
      cache,
      summarizers: [badMetaProvider],
      requireMetadata: true,
    })
    expect(onlyBad.summary).toBe('')
    expect(onlyBad.withinCap).toBe(false)
    expect(onlyBad.rejectionReason).toBe('missing-metadata')
    expect(onlyBad.model).toBeUndefined()
    expect(onlyBad.prompt).toBeUndefined()
    expect(cache.entries()).toEqual({})

    const goodMetaProvider: AISummarizationProvider = {
      name: 'good-meta',
      summarize: async () => ({
        summary: 'Clean verified summary.',
        withinCap: true,
        model: 'real-model-v1',
        prompt: 'section-tldr-v1',
      }),
    }
    const fallbackOk = await summarizeCached(input, {
      cache,
      summarizers: [badMetaProvider, goodMetaProvider],
      requireMetadata: true,
    })
    expect(fallbackOk).toMatchObject({
      summary: 'Clean verified summary.',
      withinCap: true,
      model: 'real-model-v1',
      prompt: 'section-tldr-v1',
      cached: false,
    })
    expect(Object.keys(cache.entries())).toHaveLength(1)

    // 3. Depth-20 transparent wrapper chain keeps ONE cache identity and hits cache with zero extra AI calls.
    const deepCache = createFileSummaryCache(tempCacheFile())
    const deepAi = makeAiProvider(['Depth twenty cached summary.'], 'gpt-5-mini', 'openai')
    const base = createProvider({ aiProvider: deepAi.ai, model: 'gpt-5-mini' })
    let deepWrapped = base
    for (let i = 1; i <= 20; i += 1) {
      deepWrapped =
        i % 2 === 0
          ? decorateSummarizer(deepWrapped, { name: `depth-dec-${i}` })
          : inheritSummarizerIdentity(
              { name: `depth-inh-${i}`, summarize: (req) => deepWrapped.summarize(req) },
              deepWrapped,
            )
    }
    const deepInput = { text: 'Depth twenty wrapper cache key prose.', ...defaults }
    const first = await summarizeCachedStrict(deepInput, {
      cache: deepCache,
      summarizer: base,
      prompt: 'p-deep',
      requireMetadata: true,
    })
    const second = await summarizeCachedStrict(deepInput, {
      cache: deepCache,
      summarizer: deepWrapped,
      prompt: 'p-deep',
      requireMetadata: true,
    })
    expect(deepAi.calls).toBe(1)
    expect(first.available && second.available).toBe(true)
    expect(first.key).toBe(second.key)
    expect(second.cached).toBe(true)
    expect(Object.keys(deepCache.entries())).toHaveLength(1)

    // 4. makeIsStrictlyUsable forwards entry.policyId when caller policyId is omitted on keyless offline hit.
    const policyCache = createFileSummaryCache(tempCacheFile())
    const policyText = 'Policy tagged offline entry prose.'
    const policyInput = { text: policyText, ...defaults }
    const taggedKey = summaryKey({
      ...policyInput,
      model: 'gpt-5-mini',
      provider: 'openai',
      policyId: 'strict-pol-v1',
    })
    policyCache.set(taggedKey, {
      summary: 'Policy tagged cached summary.',
      withinCap: true,
      model: 'gpt-5-mini',
      provider: 'openai',
      prompt: 'p-pol',
      policyId: 'strict-pol-v1',
      contentKey: summaryContentKey(policyInput),
    })
    const observedPolicyIds: Array<string | undefined> = []
    const offlinePolHit = await summarizeCachedStrict(policyInput, {
      cache: policyCache,
      summarizers: [],
      requireMetadata: true,
      validateSummary: (_summary, ctx) => {
        observedPolicyIds.push(ctx.policyId)
        return ctx.policyId === 'strict-pol-v1'
      },
    })
    expect(observedPolicyIds).toEqual(['strict-pol-v1'])
    expect(offlinePolHit).toMatchObject({
      available: true,
      cached: true,
      summary: 'Policy tagged cached summary.',
    })
  })

  it('W39-01: supports mutually exclusive cacheFilePath in summarizeCachedStrict and summarizeBatchStrict without creating empty files offline', async () => {
    const file = tempCacheFile()
    const defaults = { format: 'tldr' as const, maxWords: 12, maxCharacters: 90 }
    const { ai } = makeAiProvider(['Batch summary persisted cleanly.'], 'strict-file-v1', 'file-ai')
    const summarizer = createProvider({ aiProvider: ai, model: 'strict-file-v1' })

    // 1. Both cache + cacheFilePath, neither, or ':memory:' reject with RangeError.
    await expect(
      summarizeCachedStrict({ text: 'Prose.', ...defaults }, {
        cache: createFileSummaryCache(file),
        cacheFilePath: file,
        summarizers: [],
      } as unknown as Parameters<typeof summarizeCachedStrict>[1]),
    ).rejects.toThrow(RangeError)
    await expect(
      summarizeBatchStrict([{ id: 'a', input: { text: 'Prose.' } }], {
        cache: createFileSummaryCache(file),
        cacheFilePath: file,
        summarizers: [],
      } as unknown as Parameters<typeof summarizeBatchStrict>[1]),
    ).rejects.toThrow(RangeError)
    await expect(
      summarizeBatchStrict([{ id: 'a', input: { text: 'Prose.' } }], {
        summarizers: [],
      } as unknown as Parameters<typeof summarizeBatchStrict>[1]),
    ).rejects.toThrow(RangeError)
    await expect(
      summarizeBatchStrict([{ id: 'a', input: { text: 'Prose.' } }], {
        cacheFilePath: ':memory:',
        summarizers: [],
      }),
    ).rejects.toThrow(RangeError)

    // 2. Pristine cold keyless batch via cacheFilePath does not touch disk.
    const cold = await summarizeBatchStrict(
      [{ id: 'sec-1', input: { text: 'Cold persistent file prose.' } }],
      { cacheFilePath: file, summarizers: [], defaults },
    )
    expect(cold['sec-1']).toMatchObject({ available: false, reason: 'provider-missing' })
    expect(existsSync(file)).toBe(false)

    // 3. Online batch via cacheFilePath writes atomically once at batch end.
    const seeded = await summarizeBatchStrict(
      [{ id: 'sec-1', input: { text: 'Cold persistent file prose.' } }],
      {
        cacheFilePath: file,
        summarizers: [summarizer],
        defaults,
        prompt: 'section-tldr-v1',
        requireMetadata: true,
      },
    )
    expect(seeded['sec-1']).toMatchObject({
      available: true,
      cached: false,
      summary: 'Batch summary persisted cleanly.',
      model: 'strict-file-v1',
      prompt: 'section-tldr-v1',
    })
    expect(existsSync(file)).toBe(true)

    // 4. Warm keyless single + batch reads via cacheFilePath recover from disk with zero provider calls.
    const warmSingle = await summarizeCachedStrict(
      { text: 'Cold persistent file prose.', ...defaults },
      { cacheFilePath: file, summarizers: [], requireMetadata: true },
    )
    expect(warmSingle).toMatchObject({
      available: true,
      cached: true,
      summary: 'Batch summary persisted cleanly.',
      model: 'strict-file-v1',
      prompt: 'section-tldr-v1',
    })

    const warmBatch = await summarizeBatchStrict(
      [{ id: 'sec-1', input: { text: 'Cold persistent file prose.' } }],
      { cacheFilePath: file, offline: true, defaults, requireMetadata: true },
    )
    expect(warmBatch['sec-1']).toMatchObject({
      available: true,
      cached: true,
      summary: 'Batch summary persisted cleanly.',
    })

    // 5. Cold offline batch with explicit saveCache: true and zero fresh admissions writes no file.
    const coldExplicitSaveFile = tempCacheFile()
    const coldExplicit = await summarizeBatchStrict(
      [{ id: 'cold-only', input: { text: 'Uncached cold offline prose.' } }],
      {
        cacheFilePath: coldExplicitSaveFile,
        offline: true,
        defaults,
        saveCache: true,
      },
    )
    expect(coldExplicit['cold-only']).toMatchObject({
      available: false,
      reason: 'offline-cache-miss',
    })
    expect(existsSync(coldExplicitSaveFile)).toBe(false)
  })

  it('W39-01: preserves all 12 concurrent cacheFilePath publications on disk and recovers 12/12 offline', async () => {
    const cacheFilePath = tempCacheFile()
    const defaults = { format: 'tldr' as const, maxWords: 12, maxCharacters: 90 }
    const docs = Array.from({ length: 12 }, (_, idx) => ({
      id: `doc-${idx + 1}`,
      text: `Concurrent architecture guide section ${idx + 1} covering zone quorum step ${idx + 1}.`,
      summary: `Covers zone quorum step ${idx + 1} cleanly.`,
    }))

    let providerCalls = 0
    const concurrentAi: AIProvider = {
      name: 'concurrent-pub-ai',
      async *chat(params) {
        providerCalls += 1
        const userText = String(params.messages[0]?.content ?? '')
        const matched = docs.find((doc) => doc.text === userText)
        await new Promise((resolve) => setTimeout(resolve, (providerCalls % 5) * 4))
        yield { type: 'text' as const, content: matched?.summary ?? 'Fallback summary.' }
        yield {
          type: 'done' as const,
          usage: { inputTokens: 12, outputTokens: 6 },
          provider: { model: 'concurrent-pub-v1' },
        }
      },
    }
    const summarizer = createProvider({ aiProvider: concurrentAi, model: 'concurrent-pub-v1' })

    // Run 12 independent concurrent cacheFilePath publications targeting the same file.
    const bundles = await Promise.all(
      docs.map((doc) =>
        createPublishedSummaries([{ id: doc.id, input: { text: doc.text } }], {
          cacheFilePath,
          summarizers: [summarizer],
          defaults,
          prompt: 'concurrent-tldr-v1',
          requireMetadata: true,
        }),
      ),
    )
    expect(providerCalls).toBe(12)
    expect(bundles.every((b) => b.stats.available === 1 && b.stats.cached === 0)).toBe(true)

    const disk = JSON.parse(readFileSync(cacheFilePath, 'utf8')) as {
      entries: Record<string, { summary: string; model?: string; prompt?: string }>
    }
    expect(Object.keys(disk.entries)).toHaveLength(12)

    // Recover all 12 entries offline with summarizers: [] and offline: true (zero extra provider calls).
    const recovered = await createPublishedSummaries(
      docs.map((doc) => ({ id: doc.id, input: { text: doc.text } })),
      {
        cacheFilePath,
        summarizers: [],
        offline: true,
        defaults,
        requireMetadata: true,
      },
    )
    expect(providerCalls).toBe(12)
    expect(recovered.stats).toEqual({
      total: 12,
      available: 12,
      unavailable: 0,
      cached: 12,
    })
    for (const doc of docs) {
      expect(recovered.byId[doc.id]).toMatchObject({
        available: true,
        cached: true,
        summary: doc.summary,
        model: 'concurrent-pub-v1',
        prompt: 'concurrent-tldr-v1',
      })
    }
  })

  it('rejects direct over-cap withinCap: false output from cache admission and revalidates warm and cold keyless reads with zero calls', async () => {
    const indexSrc = readFileSync(new URL('../index.ts', import.meta.url), 'utf8')
    const indexDoc = indexSrc.slice(0, indexSrc.indexOf('*/'))
    expect(indexDoc).toContain("onCapFailure: 'throw'")
    expect(indexDoc).toContain('withinCap: false')
    expect(indexDoc).toContain("onCapFailure: 'empty'")

    // 1. Direct provider.summarize returns closest over-cap with withinCap: false, yet summarizeCachedStrict rejects & never caches it.
    const overCapAi = makeAiProvider(
      ['This complete sentence always exceeds the tiny four word cap.'],
      'overcap-cache-v1',
      'openai',
    )
    const overCapSummarizer = createProvider({
      aiProvider: overCapAi.ai,
      model: 'overcap-cache-v1',
    })
    const directRes = await overCapSummarizer.summarize({
      text: 'Direct vs strict cache prose.',
      format: 'tldr',
      maxWords: 4,
      attempts: 1,
    })
    expect(directRes.withinCap).toBe(false)
    expect(directRes.summary.length).toBeGreaterThan(0)

    const rejectFile = tempCacheFile()
    const rejectCache = createFileSummaryCache(rejectFile)
    const strictRejected = await summarizeCachedStrict(
      { text: 'Direct vs strict cache prose.', format: 'tldr', maxWords: 4, attempts: 1 },
      { cache: rejectCache, summarizer: overCapSummarizer, prompt: 'meta-v1', saveCache: true },
    )
    expect(strictRejected).toMatchObject({
      available: false,
      cached: false,
      reason: 'cap-exceeded',
    })
    expect(Object.keys(rejectCache.entries())).toHaveLength(0)

    // 2. Seed online, confirm options.prompt never enters messages/system, then verify warm + cold keyless revalidation with zero provider calls.
    const capturedParams: Array<{ system?: string; messages: unknown[] }> = []
    let onlineCalls = 0
    const trackingAi: AIProvider = {
      name: 'openai',
      async *chat(params) {
        onlineCalls += 1
        capturedParams.push({ system: params.system, messages: [...params.messages] })
        yield { type: 'text' as const, content: 'Flushes WAL across zones.' }
        yield {
          type: 'done' as const,
          usage: { inputTokens: 10, outputTokens: 5 },
          provider: { model: 'tracked-v1' },
        }
      },
    }
    const cacheFile = tempCacheFile()
    const onlineCache = createFileSummaryCache(cacheFile)
    const seeded = await summarizeCachedStrict(
      {
        text: 'Nodes flush WAL before quorum ack.',
        focus: 'durability',
        format: 'tldr',
        maxWords: 10,
      },
      {
        cache: onlineCache,
        summarizer: createProvider({ aiProvider: trackingAi, model: 'tracked-v1' }),
        prompt: 'PROVENANCE_ONLY_META_V1',
        requireMetadata: true,
        saveCache: true,
      },
    )
    expect(onlineCalls).toBe(1)
    expect(seeded).toMatchObject({
      available: true,
      cached: false,
      model: 'tracked-v1',
      prompt: 'PROVENANCE_ONLY_META_V1',
    })
    expect(capturedParams[0]!.system).toContain('durability')
    expect(capturedParams[0]!.system).not.toContain('PROVENANCE_ONLY_META_V1')
    expect(JSON.stringify(capturedParams[0]!.messages)).not.toContain('PROVENANCE_ONLY_META_V1')

    // Warm keyless read revalidates caps/validator/metadata with 0 calls.
    const warmKeyless = await summarizeCachedStrict(
      {
        text: 'Nodes flush WAL before quorum ack.',
        focus: 'durability',
        format: 'tldr',
        maxWords: 10,
      },
      {
        cache: createFileSummaryCache(cacheFile),
        summarizers: [],
        prompt: 'DIFFERENT_META_V2',
        requireMetadata: true,
      },
    )
    expect(onlineCalls).toBe(1)
    expect(warmKeyless).toMatchObject({
      available: true,
      cached: true,
      model: 'tracked-v1',
      prompt: 'PROVENANCE_ONLY_META_V1',
    })

    // Warm keyless read rejects cached row when caller validateSummary fails (falls through to provider-missing with 0 calls, never serving rejected text).
    const warmRejectedByValidator = await summarizeCachedStrict(
      {
        text: 'Nodes flush WAL before quorum ack.',
        focus: 'durability',
        format: 'tldr',
        maxWords: 10,
      },
      {
        cache: createFileSummaryCache(cacheFile),
        summarizers: [],
        validateSummary: (s) => !s.includes('WAL'),
        requireMetadata: true,
      },
    )
    expect(onlineCalls).toBe(1)
    expect(warmRejectedByValidator).toMatchObject({
      available: false,
      cached: false,
      reason: 'provider-missing',
    })
    expect('summary' in warmRejectedByValidator && warmRejectedByValidator.summary).toBeFalsy()

    // Online call whose candidate fails validateSummary returns reason: 'invalid-output' and admits 0 entries to cache.
    const invalidFreshCache = createFileSummaryCache(tempCacheFile())
    const invalidFreshAi = makeAiProvider(['DRAFT forbidden marker.'], 'tracked-v1', 'openai')
    const invalidFresh = await summarizeCachedStrict(
      { text: 'Fresh invalid validation test.', format: 'tldr', maxWords: 10, attempts: 1 },
      {
        cache: invalidFreshCache,
        summarizer: createProvider({ aiProvider: invalidFreshAi.ai, model: 'tracked-v1' }),
        validateSummary: (s) => !s.includes('DRAFT'),
        prompt: 'meta-v1',
        requireMetadata: true,
      },
    )
    expect(invalidFresh).toMatchObject({
      available: false,
      cached: false,
      reason: 'invalid-output',
    })
    expect(Object.keys(invalidFreshCache.entries())).toHaveLength(0)

    // Cold keyless read misses cleanly without creating an empty cache file or calling any provider.
    const coldPath = tempCacheFile()
    const coldKeyless = await summarizeCachedStrict(
      { text: 'Never summarized prose.', format: 'tldr', maxWords: 10 },
      { cacheFilePath: coldPath, summarizers: [], requireMetadata: true },
    )
    expect(onlineCalls).toBe(1)
    expect(coldKeyless).toMatchObject({
      available: false,
      cached: false,
      reason: 'provider-missing',
    })
    expect(existsSync(coldPath)).toBe(false)
  })

  it('documents and enforces that summaryContentKey excludes model and provider while summaryKey includes both', () => {
    const shared = {
      text: 'Replicas flush write-ahead logs across zones.',
      focus: 'durability',
      maxWords: 20,
      maxCharacters: 140,
      sentences: 1,
      format: 'tldr' as const,
      policyId: 'policy-v1',
    }
    const inputA = { ...shared, model: 'model-alpha', provider: 'provider-alpha' }
    const inputB = { ...shared, model: 'model-beta', provider: 'provider-beta' }

    // Runtime identity boundary: identical content/policy shares summaryContentKey across models/providers,
    // while summaryKey distinguishes them.
    expect(summaryContentKey(inputA)).toBe(summaryContentKey(inputB))
    expect(summaryContentKey(inputA)).toBe(summaryContentKey(shared))
    expect(summaryKey(inputA)).not.toBe(summaryKey(inputB))
    expect(summaryKey(inputA)).not.toBe(summaryKey(shared))

    // Module JSDoc Behavioral Guarantees must match the exact boundary without claiming both keys hash model/provider.
    const indexSrc = readFileSync(new URL('../index.ts', import.meta.url), 'utf8')
    const indexDoc = indexSrc.slice(0, indexSrc.indexOf('*/'))
    expect(indexDoc).not.toContain('\u2014')
    expect(indexDoc).not.toMatch(
      /`summaryKey\(\)`\/`summaryContentKey\(\)` hash [^.\n]*`model`[^.\n]*`provider`/,
    )
    const identityLine = indexDoc
      .split('\n')
      .find((line) => line.includes('**Identity & wrappers:**'))
    expect(identityLine).toBeDefined()
    expect(identityLine).toMatch(/only `summaryKey\(\)` adds `model` and `provider`/i)
  })
})
