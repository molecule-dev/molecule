/**
 * The OpenAI chat bond is built on its first use and is the default chat
 * provider of `@molecule/api-ai`.
 *
 * Building the provider reads `OPENAI_API_KEY` and throws without one. The
 * setup helper used to build it at boot, so an app bonded through it refused to
 * start until the key was in place, and one whose AI features are optional (a
 * scripted receptionist, a summary that falls back to truncation) could not
 * start at all without one, where the same app bonded to any other chat
 * provider could.
 *
 * The helper also registers the provider through `@molecule/api-ai` itself. A
 * named bond on its own is returned by `getProvider()` but is no default
 * provider for `validateBonds()`, which wants one for the chat category.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { getProvider, getProviderByName, hasProvider, requireProvider } from '@molecule/api-ai'
import { createProvider } from '@molecule/api-ai-openai'
import { reset, validateBonds } from '@molecule/api-bond'

import { setupAiOpenai } from '../setup.js'

interface ChatProvider {
  name: string
  apiKey: string
  defaultModel: string
}

const bondedChat = (): ChatProvider => {
  const hit = getProviderByName('openai')
  if (!hit) throw new Error('nothing is bonded under ai/openai')
  return hit as ChatProvider
}

/** The bond types `validateBonds()` reports, or none when it passes. */
const reportedTypes = (): string[] => {
  try {
    validateBonds()
    return []
  } catch (error) {
    const lists = String((error as Error).message).matchAll(/providers: ([a-z-]+(?:, [a-z-]+)*)/g)
    return [...lists].flatMap((match) => match[1].split(', '))
  }
}

const ENV = ['OPENAI_API_KEY', 'OPENAI_BASE_URL', 'OPENAI_TEXT_MODEL', 'NODE_ENV'] as const
const saved: Partial<Record<(typeof ENV)[number], string | undefined>> = {}

beforeEach(() => {
  reset()
  for (const name of ENV) {
    saved[name] = process.env[name]
    delete process.env[name]
  }
})

afterEach(() => {
  for (const name of ENV) {
    if (saved[name] === undefined) delete process.env[name]
    else process.env[name] = saved[name]
  }
})

describe('setupAiOpenai', () => {
  it('bonds without a key, so an app whose AI is optional still starts', async () => {
    await expect(setupAiOpenai()).resolves.toBeUndefined()
    expect(hasProvider()).toBe(true)
    expect(getProviderByName('openai')).toBeDefined()
  })

  it('is the provider every accessor of the chat package returns', async () => {
    process.env.OPENAI_API_KEY = 'a-key'
    await setupAiOpenai()
    const bonded = bondedChat()
    expect(getProvider()).toBe(bonded)
    expect(requireProvider()).toBe(bonded)
    expect(hasProvider()).toBe(true)
    expect(hasProvider('openai')).toBe(true)
  })

  it('satisfies validateBonds(), which wants a default provider for the chat category', async () => {
    await setupAiOpenai()
    expect(reportedTypes()).not.toContain('ai')
  })

  it('reads the key when it is first used, not when it is bonded', async () => {
    await setupAiOpenai()
    process.env.OPENAI_API_KEY = 'a-key-set-after-boot'
    expect(bondedChat().name).toBe('openai')
    expect(bondedChat().apiKey).toBe('a-key-set-after-boot')
  })

  it('fails the first call that needs a key, with the provider\u2019s own message', async () => {
    await setupAiOpenai()
    expect(() => bondedChat().name).toThrow(/OPENAI_API_KEY is not set/)
  })

  it('carries a write made through the bond into the provider', async () => {
    process.env.OPENAI_API_KEY = 'a-key'
    await setupAiOpenai()
    const chat = bondedChat()
    chat.defaultModel = 'a-model-chosen-at-runtime'
    expect(bondedChat().defaultModel).toBe('a-model-chosen-at-runtime')
    expect(bondedChat().apiKey).toBe('a-key')
  })

  it('defaults to the cheap model outside production', async () => {
    process.env.OPENAI_API_KEY = 'a-key'
    process.env.NODE_ENV = 'test'
    await setupAiOpenai()
    expect(bondedChat().defaultModel).toBe('gpt-4o-mini')
  })

  it('honors OPENAI_TEXT_MODEL over the cheap default', async () => {
    process.env.OPENAI_API_KEY = 'a-key'
    process.env.OPENAI_TEXT_MODEL = 'an-explicit-model'
    await setupAiOpenai()
    expect(bondedChat().defaultModel).toBe('an-explicit-model')
  })

  it("leaves the model to the provider's own default in production", async () => {
    process.env.OPENAI_API_KEY = 'a-key'
    process.env.NODE_ENV = 'production'
    await setupAiOpenai()
    const own = createProvider({ apiKey: 'a-key' })
    expect(bondedChat().defaultModel).toBe(own.defaultModel)
    expect(bondedChat().defaultModel).not.toBe('gpt-4o-mini')
  })
})
