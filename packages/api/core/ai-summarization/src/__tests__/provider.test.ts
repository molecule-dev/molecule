import { beforeEach, describe, expect, it } from 'vitest'

import { bond, configure, reset } from '@molecule/api-bond'

import {
  getProvider,
  getProviderByName,
  hasProvider,
  requireProvider,
  setProvider,
} from '../provider.js'
import type { AISummarizationProvider } from '../types.js'

const stubSummarizer = (name = 'custom'): AISummarizationProvider => ({
  name,
  async summarize() {
    return { summary: `stub:${name}` }
  },
})

describe('ai-summarization provider accessor (api-bond registry)', () => {
  beforeEach(() => {
    reset()
    configure({ strict: false, verbose: false })
  })

  it('starts with no provider bonded', () => {
    expect(hasProvider()).toBe(false)
    expect(getProvider()).toBeNull()
  })

  it('requireProvider throws when nothing is bonded', () => {
    expect(() => requireProvider()).toThrow(/not configured/)
  })

  it('setProvider then getProvider round-trips through the registry', () => {
    const p = stubSummarizer()
    setProvider(p)
    expect(getProvider()).toBe(p)
    expect(requireProvider()).toBe(p)
    expect(hasProvider()).toBe(true)
  })

  it('supports named providers via the registry', () => {
    const p = stubSummarizer('fast')
    setProvider('fast', p)
    expect(getProviderByName('fast')).toBe(p)
    // First named registration also fills the singleton fallback.
    expect(getProvider()).toBe(p)
  })

  it('sees a provider bonded by name alone, which getProvider() returns', () => {
    // One named provider and no singleton: the form a bond setup uses.
    const p = stubSummarizer('fast')
    bond('ai-summarization', 'fast', p)
    expect(getProvider()).toBe(p)
    expect(hasProvider()).toBe(true)
  })

  it('stays false while two named providers leave the default one ambiguous', () => {
    bond('ai-summarization', 'fast', stubSummarizer('fast'))
    bond('ai-summarization', 'slow', stubSummarizer('slow'))
    expect(getProvider()).toBeNull()
    expect(hasProvider()).toBe(false)
  })

  it('passes maxCharacters and returns effective constraints on the core contract', async () => {
    const custom: AISummarizationProvider = {
      name: 'bounded',
      async summarize(input) {
        return {
          summary: 'Bounded summary.',
          withinCap: true,
          attempts: 1,
          constraints: {
            maxLength: input.maxLength,
            maxWords: input.maxWords,
            maxCharacters: input.maxCharacters,
            sentences: input.sentences ?? 1,
            maxAttempts: input.attempts ?? 3,
          },
        }
      },
    }
    setProvider(custom)
    const res = await requireProvider().summarize({
      text: 'Long guide.',
      maxLength: 20,
      maxWords: 15,
      maxCharacters: 90,
      sentences: 1,
    })
    expect(res.constraints).toEqual({
      maxLength: 20,
      maxWords: 15,
      maxCharacters: 90,
      sentences: 1,
      maxAttempts: 3,
    })
  })
})
