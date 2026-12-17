/**
 * Tests for the package barrel: public exports, secret registration, and
 * wiring through the `@molecule/api-ai-speech` accessor.
 *
 * @module
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { getProvider, requireProvider, setProvider } from '@molecule/api-ai-speech'
import { getSecretDefinition } from '@molecule/api-secrets'

import * as barrel from '../index.js'
import { jsonResponse, listenBody, mockFetch, requestAt, sampleAudio } from './helpers.js'

vi.mock('@molecule/api-analytics', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  trackBondFailure: vi.fn(),
}))

const savedKey = process.env.DEEPGRAM_API_KEY

beforeEach(() => {
  vi.resetAllMocks()
  vi.stubGlobal('fetch', mockFetch)
  process.env.DEEPGRAM_API_KEY = 'barrel-key'
})

afterEach(() => {
  vi.unstubAllGlobals()
  if (savedKey === undefined) delete process.env.DEEPGRAM_API_KEY
  else process.env.DEEPGRAM_API_KEY = savedKey
})

describe('package barrel', () => {
  it('exports the provider, factory, error class, constants and secrets', () => {
    expect(barrel.provider.name).toBe('deepgram')
    expect(typeof barrel.createProvider).toBe('function')
    expect(new barrel.DeepgramApiError({ status: 500, message: 'x' })).toBeInstanceOf(Error)
    expect(barrel.DEEPGRAM_DEFAULT_BASE_URL).toBe('https://api.deepgram.com/v1')
    expect(barrel.DEEPGRAM_DEFAULT_STT_MODEL).toBe('nova-3')
    expect(barrel.DEEPGRAM_DEFAULT_VOICE).toBe('aura-2-thalia-en')
    expect(barrel.DEEPGRAM_DEFAULT_DIARIZE_MODEL).toBe('latest')
    expect(barrel.DEEPGRAM_DEFAULT_MAX_RETRIES).toBe(2)
    expect(barrel.aiSpeechDeepgramSecretDefinitions.map((secret) => secret.key)).toEqual([
      'DEEPGRAM_API_KEY',
      'DEEPGRAM_BASE_URL',
    ])
  })

  it('keeps the internal HTTP and mapping helpers private', () => {
    expect(barrel).not.toHaveProperty('deepgramFetch')
    expect(barrel).not.toHaveProperty('parseListenResponse')
  })

  it('registers its secrets with the runtime registry on import', () => {
    expect(getSecretDefinition('DEEPGRAM_API_KEY')).toMatchObject({
      required: true,
      helpUrl: 'https://console.deepgram.com/',
    })
    expect(getSecretDefinition('DEEPGRAM_BASE_URL')).toMatchObject({ required: false })
  })

  it('bonds through the core accessor and serves requests', async () => {
    setProvider(barrel.provider)
    mockFetch.mockResolvedValueOnce(jsonResponse(200, listenBody({ transcript: 'wired' })))

    const speech = requireProvider()
    expect(getProvider()).toBe(barrel.provider)
    if (!speech.transcribe) throw new Error('transcribe should be implemented')
    const { text } = await speech.transcribe({ audio: sampleAudio })

    expect(text).toBe('wired')
    expect(requestAt().headers.get('authorization')).toBe('Token barrel-key')
  })
})
