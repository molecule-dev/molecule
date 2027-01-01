import { beforeEach, describe, expect, it } from 'vitest'

import { bond, configure, reset } from '@molecule/api-bond'

import {
  getAllProviders,
  getProvider,
  getProviderByName,
  hasProvider,
  requireProvider,
  setProvider,
} from '../provider.js'
import type { AIProvider, ChatEvent, TokenUsage } from '../types.js'

// ---------------------------------------------------------------------------
// Mock AI providers
// ---------------------------------------------------------------------------

const mockAnthropicProvider: AIProvider = {
  name: 'anthropic',
  async *chat() {
    yield { type: 'done' as const, usage: { inputTokens: 0, outputTokens: 0 } }
  },
}

const mockOpenAIProvider: AIProvider = {
  name: 'openai',
  async *chat() {
    yield { type: 'done' as const, usage: { inputTokens: 0, outputTokens: 0 } }
  },
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('AI provider bond', () => {
  beforeEach(() => {
    reset()
    configure({ strict: false, verbose: false })
  })

  // -------------------------------------------------------------------------
  // setProvider (singleton)
  // -------------------------------------------------------------------------

  describe('setProvider(provider) — singleton', () => {
    it('registers a singleton provider', () => {
      setProvider(mockAnthropicProvider)
      expect(getProvider()).toBe(mockAnthropicProvider)
    })

    it('overwrites a previous singleton', () => {
      setProvider(mockAnthropicProvider)
      setProvider(mockOpenAIProvider)
      expect(getProvider()).toBe(mockOpenAIProvider)
    })
  })

  // -------------------------------------------------------------------------
  // setProvider (named)
  // -------------------------------------------------------------------------

  describe('setProvider(name, provider) — named', () => {
    it('registers a named provider', () => {
      setProvider('anthropic', mockAnthropicProvider)
      expect(getProviderByName('anthropic')).toBe(mockAnthropicProvider)
    })

    it('supports multiple named providers', () => {
      setProvider('anthropic', mockAnthropicProvider)
      setProvider('openai', mockOpenAIProvider)
      expect(getProviderByName('anthropic')).toBe(mockAnthropicProvider)
      expect(getProviderByName('openai')).toBe(mockOpenAIProvider)
    })

    it('auto-registers the first named provider as singleton fallback', () => {
      setProvider('anthropic', mockAnthropicProvider)
      expect(getProvider()).toBe(mockAnthropicProvider)
    })

    it('DECLINES (returns null) once a second differently-named provider is registered — the ambiguity bug', () => {
      // Regression: registration order used to silently decide which
      // provider answered forever (the FIRST named provider auto-promoted to
      // the singleton, and a later distinct name never displaced it). Now
      // getProvider() declines instead of returning a stale first-registered
      // pick — matching the documented "ambiguous → null" rule that already
      // applied to the no-singleton-at-all case.
      setProvider('anthropic', mockAnthropicProvider)
      expect(getProvider()).toBe(mockAnthropicProvider) // single named provider: unambiguous
      setProvider('openai', mockOpenAIProvider)
      expect(getProvider()).toBeNull() // now ambiguous: two distinct named providers, no explicit default
      // Both remain reachable by name — callers must disambiguate explicitly.
      expect(getProviderByName('anthropic')).toBe(mockAnthropicProvider)
      expect(getProviderByName('openai')).toBe(mockOpenAIProvider)
    })

    it('an explicit singleton set BEFORE named providers is unaffected by later ambiguity', () => {
      const explicitDefault: AIProvider = {
        name: 'explicit',
        async *chat() {
          yield { type: 'done' as const, usage: { inputTokens: 0, outputTokens: 0 } }
        },
      }
      setProvider(explicitDefault)
      setProvider('anthropic', mockAnthropicProvider)
      setProvider('openai', mockOpenAIProvider)
      // An explicit setProvider(provider) singleton always wins — it was never
      // an auto-promotion, so the "second name → decline" rule does not apply.
      expect(getProvider()).toBe(explicitDefault)
    })

    it('an explicit singleton set AFTER auto-promotion also always wins', () => {
      setProvider('anthropic', mockAnthropicProvider) // auto-promotes anthropic
      setProvider('openai', mockOpenAIProvider) // now ambiguous
      expect(getProvider()).toBeNull()
      const explicitDefault: AIProvider = {
        name: 'explicit',
        async *chat() {
          yield { type: 'done' as const, usage: { inputTokens: 0, outputTokens: 0 } }
        },
      }
      setProvider(explicitDefault) // explicit call clears the auto-promoted flag
      expect(getProvider()).toBe(explicitDefault)
    })
  })

  // -------------------------------------------------------------------------
  // getProvider
  // -------------------------------------------------------------------------

  describe('getProvider', () => {
    it('returns null when no provider is bonded', () => {
      expect(getProvider()).toBeNull()
    })

    it('returns the singleton provider', () => {
      setProvider(mockAnthropicProvider)
      expect(getProvider()).toBe(mockAnthropicProvider)
    })
  })

  // -------------------------------------------------------------------------
  // requireProvider
  // -------------------------------------------------------------------------

  describe('requireProvider', () => {
    it('throws the generic "not configured" message when nothing is bonded', () => {
      expect(() => requireProvider()).toThrow(/not configured/i)
    })

    it('returns the resolved provider when unambiguous', () => {
      setProvider('anthropic', mockAnthropicProvider)
      expect(requireProvider()).toBe(mockAnthropicProvider)
    })

    it('throws a DISTINCT, actionable message when declining due to ambiguity — disambiguated from "nothing bonded"', () => {
      setProvider('anthropic', mockAnthropicProvider)
      setProvider('openai', mockOpenAIProvider)
      // Pre-fix, this threw the same generic "not configured" message as the
      // true-nothing-bonded case even though two real providers ARE bonded —
      // an executor debugging this had no way to tell "bond something" from
      // "pick one of the two already-bonded providers".
      expect(() => requireProvider()).toThrow(/getProviderByName/)
      expect(() => requireProvider()).not.toThrow(/not configured/i)
    })
  })

  // -------------------------------------------------------------------------
  // getProviderByName
  // -------------------------------------------------------------------------

  describe('getProviderByName', () => {
    it('returns null for unknown name', () => {
      expect(getProviderByName('nonexistent')).toBeNull()
    })

    it('returns the named provider', () => {
      setProvider('anthropic', mockAnthropicProvider)
      expect(getProviderByName('anthropic')).toBe(mockAnthropicProvider)
    })
  })

  // -------------------------------------------------------------------------
  // getAllProviders
  // -------------------------------------------------------------------------

  describe('getAllProviders', () => {
    it('returns empty map when none bonded', () => {
      expect(getAllProviders().size).toBe(0)
    })

    it('returns all named providers', () => {
      setProvider('anthropic', mockAnthropicProvider)
      setProvider('openai', mockOpenAIProvider)
      const all = getAllProviders()
      expect(all.size).toBe(2)
      expect(all.get('anthropic')).toBe(mockAnthropicProvider)
      expect(all.get('openai')).toBe(mockOpenAIProvider)
    })
  })

  // -------------------------------------------------------------------------
  // hasProvider
  // -------------------------------------------------------------------------

  describe('hasProvider', () => {
    it('returns false when nothing is bonded', () => {
      expect(hasProvider()).toBe(false)
    })

    it('sees a provider bonded by name alone, which getProvider() returns', () => {
      // One named provider and no singleton: the form a bond setup uses.
      bond('ai', 'openai', mockOpenAIProvider)
      expect(getProvider()).toBe(mockOpenAIProvider)
      expect(hasProvider()).toBe(true)
    })

    it('stays false while two named providers leave the default one ambiguous', () => {
      bond('ai', 'openai', mockOpenAIProvider)
      bond('ai', 'anthropic', mockAnthropicProvider)
      expect(getProvider()).toBeNull()
      expect(hasProvider()).toBe(false)
    })

    it('returns true when a singleton is bonded', () => {
      setProvider(mockAnthropicProvider)
      expect(hasProvider()).toBe(true)
    })

    it('returns false for unknown named provider', () => {
      expect(hasProvider('nonexistent')).toBe(false)
    })

    it('returns true for bonded named provider', () => {
      setProvider('anthropic', mockAnthropicProvider)
      expect(hasProvider('anthropic')).toBe(true)
    })

    it('returns false for different name', () => {
      setProvider('anthropic', mockAnthropicProvider)
      expect(hasProvider('openai')).toBe(false)
    })

    it('returns true for singleton after auto-fallback from named registration', () => {
      setProvider('openai', mockOpenAIProvider)
      expect(hasProvider()).toBe(true)
    })
  })

  // -------------------------------------------------------------------------
  // Streaming contract: abort propagation, error vs completion, usage capture
  // -------------------------------------------------------------------------

  describe('streaming lifecycle contract', () => {
    it('propagates disconnect AbortSignal and captures mid-stream usage without continuing generation', async () => {
      const controller = new AbortController()
      let chunksProduced = 0
      const streamingProvider: AIProvider = {
        name: 'streaming',
        async *chat(params) {
          yield {
            type: 'usage',
            usage: { inputTokens: 120, outputTokens: 15 },
          }
          for (const chunk of ['Hello', ' world', ' ignored']) {
            if (params.signal?.aborted) return
            chunksProduced += 1
            yield { type: 'text', content: chunk }
          }
          yield { type: 'done', usage: { inputTokens: 120, outputTokens: 45 } }
        },
      }
      setProvider(streamingProvider)

      let text = ''
      let latestUsage: TokenUsage | null = null
      let completed = false
      for await (const event of requireProvider().chat({
        messages: [{ role: 'user', content: 'Hi' }],
        signal: controller.signal,
      })) {
        if (event.type === 'usage') latestUsage = event.usage
        if (event.type === 'text') {
          text += event.content
          if (chunksProduced === 1) controller.abort()
        }
        if (event.type === 'done') {
          latestUsage = event.usage
          completed = true
        }
      }

      expect(text).toBe('Hello')
      expect(chunksProduced).toBe(1)
      expect(completed).toBe(false)
      expect(latestUsage).toEqual({ inputTokens: 120, outputTokens: 15 })
    })

    it('distinguishes stream error events from completion', async () => {
      const failingProvider: AIProvider = {
        name: 'failing',
        async *chat(): AsyncIterable<ChatEvent> {
          yield { type: 'text', content: 'partial' }
          yield { type: 'error', message: 'upstream rate limit', errorKey: 'rate_limit' }
        },
      }
      setProvider(failingProvider)

      const consume = async (): Promise<{ text: string; usage: TokenUsage | null }> => {
        let text = ''
        let usage: TokenUsage | null = null
        for await (const event of requireProvider().chat({
          messages: [{ role: 'user', content: 'Hi' }],
        })) {
          if (event.type === 'text') text += event.content
          if (event.type === 'error') throw new Error(event.message)
          if (event.type === 'done') usage = event.usage
        }
        return { text, usage }
      }

      await expect(consume()).rejects.toThrow('upstream rate limit')
    })
  })
})
