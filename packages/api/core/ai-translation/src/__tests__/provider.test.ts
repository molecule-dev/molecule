import { beforeEach, describe, expect, it } from 'vitest'

import { bond, reset } from '@molecule/api-bond'

import { getProvider, hasProvider, requireProvider, setProvider } from '../provider.js'
import type { AITranslationProvider } from '../types.js'

const BOND_TYPE = 'ai-translation'

const stub = (name = 'mock'): AITranslationProvider => ({ name }) as AITranslationProvider

describe('ai-translation provider', () => {
  beforeEach(() => {
    // Isolate tests by clearing the shared @molecule/api-bond registry.
    reset()
  })

  it('starts with no provider bonded', () => {
    expect(hasProvider()).toBe(false)
    expect(getProvider()).toBeNull()
  })

  it('requireProvider throws when nothing is bonded', () => {
    expect(() => requireProvider()).toThrow(/AITranslation provider not configured/)
  })

  it('setProvider then getProvider returns the bonded instance', () => {
    const p = stub()
    setProvider(p)
    expect(getProvider()).toBe(p)
    expect(hasProvider()).toBe(true)
  })

  it('requireProvider returns the bonded instance', () => {
    const p = stub()
    setProvider(p)
    expect(requireProvider()).toBe(p)
  })

  it('setProvider replaces the previous provider', () => {
    const a = stub('a')
    const b = stub('b')
    setProvider(a)
    setProvider(b)
    expect(getProvider()).toBe(b)
  })

  it('bond() on the shared @molecule/api-bond registry is visible via the accessors', () => {
    // The exact bug this migration fixes: a generic bond(category, provider) call
    // was previously a silent no-op for this core. It must now be seen by the
    // core's own getProvider()/hasProvider()/requireProvider().
    const p = stub('via-registry')
    bond(BOND_TYPE, p)
    expect(hasProvider()).toBe(true)
    expect(getProvider()).toBe(p)
    expect(requireProvider()).toBe(p)
  })

  it('supports uncached-only batching keyed by source, target, text, and formality while restoring original order', async () => {
    const calls: Array<{ text: string[]; formality?: string; targetLang: string }> = []
    const provider: AITranslationProvider = {
      name: 'mock-batch',
      async translate(params) {
        const inputs = Array.isArray(params.text) ? params.text : [params.text]
        calls.push({ text: inputs, formality: params.formality, targetLang: params.targetLang })
        return {
          translations: inputs.map((t) => ({
            text: `[${params.targetLang}:${params.formality ?? 'default'}]${t}`,
            detectedSourceLang: params.sourceLang ?? 'EN',
          })),
        }
      },
      async getSupportedLanguages() {
        return [{ language: 'DE', name: 'German', supportsFormality: true }]
      },
      async getUsage() {
        return { characterCount: 0, characterLimit: 500_000 }
      },
    }
    setProvider(provider)

    const cache = new Map<string, string>()
    const keyOf = (
      sourceLang: string | undefined,
      targetLang: string,
      text: string,
      formality: string | undefined,
    ): string => [sourceLang ?? '', targetLang, formality ?? '', text].join('\0')

    const translateWithCache = async (
      inputs: string[],
      opts: { sourceLang?: string; targetLang: string; formality?: 'more' | 'less' },
    ): Promise<string[]> => {
      const missing: string[] = []
      const seenMissing = new Set<string>()
      for (const text of inputs) {
        const key = keyOf(opts.sourceLang, opts.targetLang, text, opts.formality)
        if (!cache.has(key) && !seenMissing.has(text)) {
          seenMissing.add(text)
          missing.push(text)
        }
      }
      if (missing.length > 0) {
        const { translations } = await requireProvider().translate({
          text: missing,
          targetLang: opts.targetLang,
          sourceLang: opts.sourceLang,
          formality: opts.formality,
        })
        missing.forEach((text, idx) => {
          cache.set(
            keyOf(opts.sourceLang, opts.targetLang, text, opts.formality),
            translations[idx].text,
          )
        })
      }
      return inputs.map((text) =>
        cache.get(keyOf(opts.sourceLang, opts.targetLang, text, opts.formality))!,
      )
    }

    const first = await translateWithCache(['Hello', 'World', 'Hello'], {
      sourceLang: 'EN',
      targetLang: 'DE',
      formality: 'more',
    })
    expect(first).toEqual(['[DE:more]Hello', '[DE:more]World', '[DE:more]Hello'])
    expect(calls).toHaveLength(1)
    expect(calls[0].text).toEqual(['Hello', 'World'])

    // Second call mixes cached + uncached inputs: only 'Again' is sent, original order preserved.
    const second = await translateWithCache(['World', 'Again', 'Hello'], {
      sourceLang: 'EN',
      targetLang: 'DE',
      formality: 'more',
    })
    expect(second).toEqual(['[DE:more]World', '[DE:more]Again', '[DE:more]Hello'])
    expect(calls).toHaveLength(2)
    expect(calls[1].text).toEqual(['Again'])

    // Different formality misses cache even for identical text + languages.
    const informal = await translateWithCache(['Hello'], {
      sourceLang: 'EN',
      targetLang: 'DE',
      formality: 'less',
    })
    expect(informal).toEqual(['[DE:less]Hello'])
    expect(calls).toHaveLength(3)
    expect(calls[2].text).toEqual(['Hello'])
  })
})
