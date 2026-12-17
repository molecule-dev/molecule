/**
 * Tests for the package barrel and secret self-registration.
 *
 * @module
 */

import { describe, expect, it } from 'vitest'

import { setProvider as setSpeechProvider } from '@molecule/api-ai-speech'
import { getSecretDefinition } from '@molecule/api-secrets'

import * as barrel from '../index.js'

describe('package barrel', () => {
  it('exports the provider, factory, error class, constants and secret definitions', () => {
    expect(barrel.provider.name).toBe('assemblyai')
    expect(typeof barrel.createProvider).toBe('function')
    expect(typeof barrel.AssemblyAIApiError).toBe('function')
    expect(barrel.ASSEMBLYAI_DEFAULT_BASE_URL).toBe('https://api.assemblyai.com/v2')
    expect(barrel.aiSpeechAssemblyaiSecretDefinitions.map((d) => d.key)).toEqual([
      'ASSEMBLYAI_API_KEY',
      'ASSEMBLYAI_BASE_URL',
    ])
  })

  it('registers its secrets on import: the key is required, the base URL optional', () => {
    expect(getSecretDefinition('ASSEMBLYAI_API_KEY')).toMatchObject({
      required: true,
      helpUrl: 'https://www.assemblyai.com/dashboard/api-keys',
    })
    expect(getSecretDefinition('ASSEMBLYAI_BASE_URL')).toMatchObject({ required: false })
    for (const definition of barrel.aiSpeechAssemblyaiSecretDefinitions) {
      expect(definition.description).toMatch(/^AssemblyAI .+ — .+/)
    }
  })

  it('bonds into the ai-speech core', () => {
    expect(() => setSpeechProvider(barrel.provider)).not.toThrow()
  })
})
