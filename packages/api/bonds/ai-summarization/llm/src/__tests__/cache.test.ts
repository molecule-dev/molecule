import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import { describe, expect, it, vi } from 'vitest'

import type { AIProvider } from '@molecule/api-ai'
import type { AISummarizationProvider } from '@molecule/api-ai-summarization'

import {
  createFileSummaryCache,
  satisfiesSummaryCaps,
  summarizeCached,
  summaryContentKey,
  summaryKey,
} from '../cache.js'
import { createProvider } from '../provider.js'

describe('summary cache', () => {
  const file = () => join(mkdtempSync(join(tmpdir(), 'mol-sum-')), 'nested', 'summaries.json')

  it('keys ignore whitespace changes and include the caps', () => {
    const a = summaryKey({ text: 'Hello   world', maxWords: 25 })
    expect(summaryKey({ text: ' Hello world\n', maxWords: 25 })).toBe(a)
    expect(summaryKey({ text: 'Hello world', maxWords: 20 })).not.toBe(a)
    expect(a).toMatch(/^[0-9a-f]{64}$/)
  })

  it('a miss calls the provider and stores; a hit does not call it; save/reopen round-trips', async () => {
    const f = file()
    const summarize = vi.fn(async () => ({ summary: 'It works.', withinCap: true }))
    const summarizer: AISummarizationProvider = { name: 'fake', summarize }
    const cache = createFileSummaryCache(f)
    const first = await summarizeCached({ text: 'long text', maxWords: 25 }, { cache, summarizer })
    expect(first).toMatchObject({ summary: 'It works.', cached: false })
    const second = await summarizeCached({ text: 'long text', maxWords: 25 }, { cache, summarizer })
    expect(second).toMatchObject({ summary: 'It works.', cached: true, key: first.key })
    expect(summarize).toHaveBeenCalledTimes(1)
    cache.save()
    expect(JSON.parse(readFileSync(f, 'utf8')).version).toBe(1)
    expect(createFileSummaryCache(f).get(first.key)?.summary).toBe('It works.')
  })

  it('does not store a summary that missed its caps', async () => {
    const cache = createFileSummaryCache(file())
    const summarizer: AISummarizationProvider = {
      name: 'fake',
      summarize: async () => ({ summary: 'Too long a sentence.', withinCap: false }),
    }
    const r = await summarizeCached({ text: 't', maxWords: 2 }, { cache, summarizer })
    expect(r.withinCap).toBe(false)
    expect(cache.entries()).toEqual({})
  })

  it('persists model metadata in the cache and returns cache hits offline without a provider', async () => {
    const f = file()
    const summarize = vi.fn(async () => ({ summary: 'Cached summary.', withinCap: true }))
    const summarizer: AISummarizationProvider = { name: 'fake', summarize }
    const cache = createFileSummaryCache(f)

    const live = await summarizeCached(
      { text: 'some prose', maxWords: 25, model: 'deepseek-chat' },
      { cache, summarizer },
    )
    expect(live).toMatchObject({
      summary: 'Cached summary.',
      model: 'deepseek-chat',
      cached: false,
    })
    cache.save()

    const reopened = createFileSummaryCache(f)
    const hit = await summarizeCached(
      { text: 'some prose', maxWords: 25, model: 'deepseek-chat' },
      { cache: reopened, offline: true },
    )
    expect(hit).toMatchObject({ summary: 'Cached summary.', model: 'deepseek-chat', cached: true })

    // Offline builds without a configured API key or model (undefined or '') still reuse
    // the cached summary and preserve the stored model attribution.
    const offlineNoModel = await summarizeCached(
      { text: 'some prose', maxWords: 25 },
      { cache: reopened, offline: true },
    )
    expect(offlineNoModel).toMatchObject({
      summary: 'Cached summary.',
      model: 'deepseek-chat',
      cached: true,
    })

    const offlineEmptyModel = await summarizeCached(
      { text: 'some prose', maxWords: 25, model: '' },
      { cache: reopened, offline: true },
    )
    expect(offlineEmptyModel).toMatchObject({
      summary: 'Cached summary.',
      model: 'deepseek-chat',
      cached: true,
    })

    const miss = await summarizeCached(
      { text: 'unseen prose', maxWords: 25, model: 'deepseek-chat' },
      { cache: reopened, offline: true },
    )
    expect(miss).toMatchObject({ summary: '', withinCap: false, cached: false })
  })

  it('rejects ambiguous multi-model cache entries when offline without a model', async () => {
    const f = file()
    const cache = createFileSummaryCache(f)
    await summarizeCached(
      { text: 'shared prose', maxWords: 25, model: 'model-a' },
      {
        cache,
        summarizer: {
          name: 'a',
          summarize: async () => ({ summary: 'Summary A.', withinCap: true }),
        },
      },
    )
    await summarizeCached(
      { text: 'shared prose', maxWords: 25, model: 'model-b' },
      {
        cache,
        summarizer: {
          name: 'b',
          summarize: async () => ({ summary: 'Summary B.', withinCap: true }),
        },
      },
    )
    cache.save()

    const reopened = createFileSummaryCache(f)
    const ambiguous = await summarizeCached(
      { text: 'shared prose', maxWords: 25 },
      { cache: reopened, offline: true },
    )
    expect(ambiguous).toMatchObject({ summary: '', withinCap: false, cached: false })

    // Naming a model explicitly still hits that model's exact cached entry.
    const exact = await summarizeCached(
      { text: 'shared prose', maxWords: 25, model: 'model-b' },
      { cache: reopened, offline: true },
    )
    expect(exact).toMatchObject({ summary: 'Summary B.', model: 'model-b', cached: true })
  })

  it('clears over-cap summaries to empty string when strictCap is enabled', async () => {
    const cache = createFileSummaryCache(file())
    const summarizer: AISummarizationProvider = {
      name: 'fake',
      summarize: async () => ({
        summary: 'A summary that ran over the requested word cap.',
        withinCap: false,
      }),
    }
    const r = await summarizeCached(
      { text: 'long section text', maxWords: 5, model: 'deepseek-chat' },
      { cache, summarizer, strictCap: true },
    )
    expect(r).toMatchObject({
      summary: '',
      withinCap: false,
      cached: false,
      model: 'deepseek-chat',
    })
    expect(cache.entries()).toEqual({})
  })

  it('persists provider-reported model in the cache even when input.model is omitted', async () => {
    const f = file()
    const ai: AIProvider = {
      name: 'reported',
      async *chat() {
        yield { type: 'text' as const, content: 'Provider reported model summary.' }
        yield {
          type: 'done' as const,
          usage: { inputTokens: 8, outputTokens: 4 },
          provider: { model: 'actual-model-v2' },
        }
      },
    }
    const summarizer = createProvider({ aiProvider: ai })
    const cache = createFileSummaryCache(f)

    const live = await summarizeCached(
      { text: 'section prose without explicit model', format: 'tldr', maxWords: 25 },
      { cache, summarizer },
    )
    expect(live).toMatchObject({
      summary: 'Provider reported model summary.',
      withinCap: true,
      model: 'actual-model-v2',
      cached: false,
    })
    expect(cache.get(live.key)?.model).toBe('actual-model-v2')
    cache.save()

    const reopened = createFileSummaryCache(f)
    const offlineHit = await summarizeCached(
      { text: 'section prose without explicit model', format: 'tldr', maxWords: 25 },
      { cache: reopened, offline: true },
    )
    expect(offlineHit).toMatchObject({
      summary: 'Provider reported model summary.',
      model: 'actual-model-v2',
      cached: true,
    })
  })

  it('prefers provider-reported result.model over requested input.model in cache entries', async () => {
    const cache = createFileSummaryCache(file())
    const summarizer: AISummarizationProvider = {
      name: 'fake',
      summarize: async () => ({
        summary: 'Short sentence.',
        withinCap: true,
        model: 'actual-model-v2',
      }),
    }
    const res = await summarizeCached(
      { text: 'aliased request', maxWords: 25, model: 'alias-model' },
      { cache, summarizer },
    )
    expect(res).toMatchObject({
      summary: 'Short sentence.',
      model: 'actual-model-v2',
      cached: false,
    })
    expect(cache.get(res.key)?.model).toBe('actual-model-v2')
  })

  it('strictCap defaults onCapFailure to empty so unusable capped completions do not throw', async () => {
    const cache = createFileSummaryCache(file())
    const unusableAI: AIProvider = {
      name: 'unusable',
      async *chat() {
        yield { type: 'text' as const, content: 'Unfinished fragment without period' }
        yield {
          type: 'done' as const,
          usage: { inputTokens: 3, outputTokens: 2 },
          provider: { model: 'actual-model-v2' },
        }
      },
    }
    const summarizer = createProvider({ aiProvider: unusableAI })

    const res = await summarizeCached(
      { text: 'some prose', format: 'tldr', maxWords: 25, attempts: 2 },
      { cache, summarizer, strictCap: true },
    )
    expect(res).toMatchObject({
      summary: '',
      withinCap: false,
      attempts: 2,
      model: 'actual-model-v2',
      cached: false,
    })
    expect(cache.entries()).toEqual({})

    // Explicit caller override on input.onCapFailure is still respected.
    await expect(
      summarizeCached(
        {
          text: 'some prose',
          format: 'tldr',
          maxWords: 25,
          attempts: 1,
          onCapFailure: 'throw',
        },
        { cache, summarizer, strictCap: true },
      ),
    ).rejects.toThrow(/no usable summary/)
  })

  it('skips rewriting the cache file when save() is called with unchanged entries and still writes on mutation or corruption', () => {
    const f = file()
    const cache = createFileSummaryCache(f)
    cache.set('k1', { summary: 'One.', withinCap: true })
    cache.save()

    // Backdate mtime so a no-op save() is provably distinguished from a rewrite.
    const past = new Date('2025-01-01T00:00:00Z')
    utimesSync(f, past, past)
    const beforeMtime = statSync(f).mtimeMs

    // Calling save() without changes on the same instance or a freshly reopened cache is a no-op.
    cache.save()
    expect(statSync(f).mtimeMs).toBe(beforeMtime)

    const reopened = createFileSummaryCache(f)
    reopened.save()
    expect(statSync(f).mtimeMs).toBe(beforeMtime)

    // Mutating the cache writes atomically and updates the file.
    reopened.set('k2', { summary: 'Two.', withinCap: true })
    reopened.save()
    expect(statSync(f).mtimeMs).toBeGreaterThan(beforeMtime)
    expect(createFileSummaryCache(f).get('k2')?.summary).toBe('Two.')

    // Corrupt cache files are still rewritten on save().
    writeFileSync(f, '{not valid json', 'utf8')
    utimesSync(f, past, past)
    const recovered = createFileSummaryCache(f)
    recovered.save()
    expect(statSync(f).mtimeMs).toBeGreaterThan(beforeMtime)
    expect(JSON.parse(readFileSync(f, 'utf8'))).toEqual({ version: 1, entries: {} })
  })

  it('revalidates legacy/unvalidated cache entries and custom-provider outputs under strictCap', async () => {
    const f = file()
    const key = summaryKey({ text: 'article body', format: 'tldr', maxWords: 5 })
    // Legacy cache entry omits withinCap and exceeds maxWords (6 words > 5).
    mkdirSync(dirname(f), { recursive: true })
    writeFileSync(
      f,
      JSON.stringify({
        version: 1,
        entries: {
          [key]: { summary: 'One two three four five six.', model: 'legacy-model' },
        },
      }),
      'utf8',
    )
    const cache = createFileSummaryCache(f)

    // Offline strictCap must reject the over-cap legacy cache entry.
    const offlineRejected = await summarizeCached(
      { text: 'article body', format: 'tldr', maxWords: 5 },
      { cache, offline: true, strictCap: true },
    )
    expect(offlineRejected).toMatchObject({ summary: '', withinCap: false, cached: false })

    // A custom provider returning an over-cap summary without setting withinCap: false
    // must also be rejected under strictCap and never cached.
    const overCapCustom: AISummarizationProvider = {
      name: 'custom',
      summarize: async () => ({
        summary: 'One two three four five six seven.',
        model: 'custom-v1',
      }),
    }
    const rejectedCustom = await summarizeCached(
      { text: 'article body', format: 'tldr', maxWords: 5 },
      { cache, summarizer: overCapCustom, strictCap: true },
    )
    expect(rejectedCustom).toMatchObject({
      summary: '',
      withinCap: false,
      cached: false,
      model: 'custom-v1',
    })

    // A legacy cache entry omitting withinCap that DOES satisfy maxWords/sentences is admitted.
    const validKey = summaryKey({ text: 'short body', format: 'tldr', maxWords: 5 })
    cache.set(validKey, { summary: 'Short valid summary.', model: 'legacy-ok' })
    const acceptedLegacy = await summarizeCached(
      { text: 'short body', format: 'tldr', maxWords: 5 },
      { cache, offline: true, strictCap: true },
    )
    expect(acceptedLegacy).toMatchObject({
      summary: 'Short valid summary.',
      withinCap: true,
      cached: true,
      model: 'legacy-ok',
    })
  })

  it('includes maxCharacters in cache keys while keeping legacy keys stable when omitted', () => {
    const base = summaryKey({ text: 'Product overview.', maxWords: 25 })
    const withChars120 = summaryKey({ text: 'Product overview.', maxWords: 25, maxCharacters: 120 })
    const withChars80 = summaryKey({ text: 'Product overview.', maxWords: 25, maxCharacters: 80 })
    expect(withChars120).not.toBe(base)
    expect(withChars80).not.toBe(base)
    expect(withChars80).not.toBe(withChars120)

    const contentBase = summaryContentKey({ text: 'Product overview.', maxWords: 25 })
    const content120 = summaryContentKey({
      text: 'Product overview.',
      maxWords: 25,
      maxCharacters: 120,
    })
    const content80 = summaryContentKey({
      text: 'Product overview.',
      maxWords: 25,
      maxCharacters: 80,
    })
    expect(content120).not.toBe(contentBase)
    expect(content80).not.toBe(content120)

    // Non-positive maxCharacters behaves identically to omitted.
    expect(summaryKey({ text: 'Product overview.', maxWords: 25, maxCharacters: 0 })).toBe(base)
  })

  it('invalidates stale cache entries across differing maxCharacters and rejects over-char entries under strictCap', async () => {
    const f = file()
    const cache = createFileSummaryCache(f)
    const docsText =
      'API reference for webhook retries, exponential backoff windows, and idempotency keys.'

    // Populate cache under a looser maxCharacters: 100 ceiling.
    const looseAI: AIProvider = {
      name: 'loose',
      async *chat() {
        yield {
          type: 'text' as const,
          content: 'Covers webhook retries, exponential backoff, and idempotency keys clearly.',
        }
        yield {
          type: 'done' as const,
          usage: { inputTokens: 10, outputTokens: 8 },
          provider: { model: 'docs-model-v1' },
        }
      },
    }
    const first = await summarizeCached(
      { text: docsText, maxCharacters: 100 },
      { cache, summarizer: createProvider({ aiProvider: looseAI }), strictCap: true },
    )
    expect(first).toMatchObject({
      withinCap: true,
      cached: false,
      model: 'docs-model-v1',
      constraints: { maxCharacters: 100, sentences: 1, maxAttempts: 3 },
    })
    cache.save()

    // Tightening maxCharacters to 45 must NOT hit the 100-char entry offline.
    const reopened = createFileSummaryCache(f)
    const offlineMiss = await summarizeCached(
      { text: docsText, maxCharacters: 45 },
      { cache: reopened, offline: true, strictCap: true },
    )
    expect(offlineMiss).toMatchObject({
      summary: '',
      withinCap: false,
      cached: false,
      constraints: { maxCharacters: 45, sentences: 1, maxAttempts: 3 },
    })

    // Offline hit with the original maxCharacters: 100 succeeds cleanly.
    const offlineHit = await summarizeCached(
      { text: docsText, maxCharacters: 100 },
      { cache: reopened, offline: true, strictCap: true },
    )
    expect(offlineHit).toMatchObject({
      summary: first.summary,
      withinCap: true,
      cached: true,
      model: 'docs-model-v1',
    })

    // Even if a stale cache file places an over-character summary at the exact key,
    // strictCap rejects it on read and refuses to cache over-character custom outputs.
    const tightKey = summaryKey({ text: docsText, maxCharacters: 45 })
    reopened.set(tightKey, {
      summary: 'A stale cached summary that definitely exceeds forty-five characters.',
      withinCap: true,
      model: 'stale-model',
    })
    const staleRejected = await summarizeCached(
      { text: docsText, maxCharacters: 45 },
      { cache: reopened, offline: true, strictCap: true },
    )
    expect(staleRejected).toMatchObject({ summary: '', withinCap: false, cached: false })
    expect(satisfiesSummaryCaps('Fits under 45 chars cleanly.', { maxCharacters: 45 })).toBe(true)
    expect(
      satisfiesSummaryCaps('Definitely longer than forty-five characters total.', {
        maxCharacters: 45,
      }),
    ).toBe(false)

    // Custom provider returning an over-character string is rejected and never cached.
    const customOver: AISummarizationProvider = {
      name: 'custom-over',
      summarize: async () => ({
        summary: 'A custom response exceeding the forty-five character ceiling.',
        model: 'custom-v2',
      }),
    }
    const rejectedFresh = await summarizeCached(
      { text: docsText, maxCharacters: 45 },
      { cache: reopened, summarizer: customOver, strictCap: true },
    )
    expect(rejectedFresh).toMatchObject({
      summary: '',
      withinCap: false,
      cached: false,
      model: 'custom-v2',
    })
  })

  it('produces repeatable cached product catalog and docs summaries online and offline', async () => {
    const f = file()
    const fixtures = [
      {
        id: 'product-kettle',
        text: 'Variable-temperature stainless steel gooseneck kettle with 0.9L capacity, hold mode, and rapid boil element for pour-over coffee.',
        reply: 'Stainless 0.9L gooseneck kettle with variable temp and hold mode.',
      },
      {
        id: 'docs-webhooks',
        text: 'Signed webhooks deliver JSON events over HTTPS with HMAC-SHA256 verification headers and automatic retries for 24 hours.',
        reply: 'Signed HTTPS webhooks verify via HMAC-SHA256 and retry for 24 hours.',
      },
    ]
    let calls = 0
    const fakeAI: AIProvider = {
      name: 'catalog-ai',
      async *chat(params) {
        calls += 1
        const userText = String(params.messages[0]?.content ?? '')
        const match = fixtures.find((item) => item.text === userText)
        yield { type: 'text' as const, content: match?.reply ?? 'Summary.' }
        yield {
          type: 'done' as const,
          usage: { inputTokens: 15, outputTokens: 10 },
          provider: { model: 'catalog-llm-1' },
        }
      },
    }
    const summarizer = createProvider({ aiProvider: fakeAI })
    const cache = createFileSummaryCache(f)

    const onlineOut: Record<string, string> = {}
    for (const item of fixtures) {
      const r = await summarizeCached(
        { text: item.text, format: 'tldr', maxWords: 14, maxCharacters: 80 },
        { cache, summarizer, strictCap: true },
      )
      expect(r.withinCap).toBe(true)
      expect(r.cached).toBe(false)
      expect(r.model).toBe('catalog-llm-1')
      onlineOut[item.id] = r.summary
    }
    cache.save()
    expect(calls).toBe(2)

    // Offline rebuild reads the committed cache file deterministically with zero AI calls.
    const offlineCache = createFileSummaryCache(f)
    const offlineOut: Record<string, string> = {}
    for (const item of fixtures) {
      const r = await summarizeCached(
        { text: item.text, format: 'tldr', maxWords: 14, maxCharacters: 80 },
        { cache: offlineCache, offline: true, strictCap: true },
      )
      expect(r.withinCap).toBe(true)
      expect(r.cached).toBe(true)
      expect(r.model).toBe('catalog-llm-1')
      offlineOut[item.id] = r.summary
    }
    expect(offlineOut).toEqual(onlineOut)
    expect(calls).toBe(2)
  })

  it('W39-01: supports mutually exclusive cacheFilePath in summarizeCached and rejects invalid cache paths', async () => {
    expect(() => createFileSummaryCache('')).toThrow(RangeError)
    expect(() => createFileSummaryCache('   ')).toThrow(RangeError)
    expect(() => createFileSummaryCache(':memory:')).toThrow(RangeError)

    const cacheFilePath = file()
    const summarize = vi.fn(async () => ({
      summary: 'Persisted via cacheFilePath.',
      withinCap: true,
      model: 'path-model-v1',
    }))
    const summarizer: AISummarizationProvider = { name: 'path-ai', summarize }

    // Mutually exclusive validation: both cache + cacheFilePath, neither, or ':memory:' reject loudly.
    await expect(
      summarizeCached({ text: 'Prose.' }, {
        cache: createFileSummaryCache(cacheFilePath),
        cacheFilePath,
        summarizer,
      } as unknown as Parameters<typeof summarizeCached>[1]),
    ).rejects.toThrow(RangeError)
    await expect(
      summarizeCached({ text: 'Prose.' }, {
        summarizer,
      } as unknown as Parameters<typeof summarizeCached>[1]),
    ).rejects.toThrow(RangeError)
    await expect(
      summarizeCached({ text: 'Prose.' }, { cacheFilePath: ':memory:', summarizer }),
    ).rejects.toThrow(RangeError)
    await expect(
      summarizeCached({ text: 'Prose.' }, { cacheFilePath: '   ', summarizer }),
    ).rejects.toThrow(RangeError)

    // Cold offline read via cacheFilePath does not create an empty file on disk.
    const coldMiss = await summarizeCached(
      { text: 'Persistent file path prose.', maxWords: 12 },
      { cacheFilePath, offline: true, strictCap: true },
    )
    expect(coldMiss).toMatchObject({ summary: '', withinCap: false, cached: false })
    expect(existsSync(cacheFilePath)).toBe(false)

    // Online call via cacheFilePath persists atomically to disk automatically.
    const seeded = await summarizeCached(
      { text: 'Persistent file path prose.', maxWords: 12 },
      { cacheFilePath, summarizer, strictCap: true },
    )
    expect(seeded).toMatchObject({
      summary: 'Persisted via cacheFilePath.',
      model: 'path-model-v1',
      cached: false,
    })
    expect(existsSync(cacheFilePath)).toBe(true)

    // Warm offline replay via cacheFilePath recovers from disk with zero provider calls.
    const warm = await summarizeCached(
      { text: 'Persistent file path prose.', maxWords: 12 },
      { cacheFilePath, offline: true, strictCap: true },
    )
    expect(warm).toMatchObject({
      summary: 'Persisted via cacheFilePath.',
      model: 'path-model-v1',
      cached: true,
    })
    expect(summarize).toHaveBeenCalledTimes(1)
  })

  it('W39-01: serializes and merges 12 concurrent cacheFilePath summarizeCached writes without losing entries', async () => {
    const cacheFilePath = file()
    const items = Array.from({ length: 12 }, (_, idx) => ({
      text: `Concurrent section ${idx + 1} explains durable quorum replication step ${idx + 1}.`,
      summary: `Durable quorum step ${idx + 1}.`,
    }))
    let providerCalls = 0
    const summarizer: AISummarizationProvider = {
      name: 'concurrent-cached-ai',
      summarize: async (input) => {
        providerCalls += 1
        const match = items.find((item) => item.text === input.text)
        // Stagger completions slightly so concurrent snapshots overlap in flight.
        await new Promise((resolve) => setTimeout(resolve, (providerCalls % 4) * 5))
        return {
          summary: match?.summary ?? 'Fallback summary.',
          withinCap: true,
          model: 'concurrent-model-v1',
        }
      },
    }

    const published = await Promise.all(
      items.map((item) =>
        summarizeCached(
          { text: item.text, maxWords: 10 },
          { cacheFilePath, summarizer, strictCap: true },
        ),
      ),
    )
    expect(published).toHaveLength(12)
    expect(published.every((row) => row.cached === false && row.withinCap === true)).toBe(true)
    expect(providerCalls).toBe(12)

    const disk = JSON.parse(readFileSync(cacheFilePath, 'utf8')) as {
      entries: Record<string, { summary: string }>
    }
    expect(Object.keys(disk.entries)).toHaveLength(12)

    const recovered = await Promise.all(
      items.map((item) =>
        summarizeCached(
          { text: item.text, maxWords: 10 },
          { cacheFilePath, offline: true, strictCap: true },
        ),
      ),
    )
    expect(recovered.map((row) => row.summary)).toEqual(items.map((item) => item.summary))
    expect(recovered.every((row) => row.cached === true)).toBe(true)
    expect(providerCalls).toBe(12)
  })
})
