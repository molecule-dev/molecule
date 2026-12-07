/**
 * The OpenAI chat bond is built on its first use.
 *
 * Building the provider reads `OPENAI_API_KEY` and throws without one. The
 * setup helper used to build it at boot, so an app bonded through it refused to
 * start until the key was in place, and one whose AI features are optional (a
 * scripted receptionist, a summary that falls back to truncation) could not
 * start at all without one, where the same app bonded to any other chat
 * provider could.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const { bonded } = vi.hoisted(() => ({
  bonded: [] as Array<{ category: string; name: string; provider: unknown }>,
}))

vi.mock('@molecule/api-bond', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  bond: (category: string, name: string, provider: unknown) => {
    bonded.push({ category, name, provider })
  },
}))

import { createProvider } from '@molecule/api-ai-openai'

import { setupAiOpenai } from '../setup.js'

interface ChatProvider {
  name: string
  apiKey: string
  defaultModel: string
}

const bondedChat = (): ChatProvider => {
  const hit = bonded.find((b) => b.category === 'ai' && b.name === 'openai')
  if (!hit) throw new Error('nothing was bonded under ai/openai')
  return hit.provider as ChatProvider
}

const ENV = ['OPENAI_API_KEY', 'OPENAI_BASE_URL', 'OPENAI_TEXT_MODEL', 'NODE_ENV'] as const
const saved: Partial<Record<(typeof ENV)[number], string | undefined>> = {}

beforeEach(() => {
  bonded.length = 0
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
    expect(bonded.map((b) => `${b.category}/${b.name}`)).toEqual(['ai/openai'])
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
