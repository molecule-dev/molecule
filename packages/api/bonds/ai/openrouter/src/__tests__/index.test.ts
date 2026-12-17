/**
 * Tests for the package barrel: its public surface, the secret registration it
 * performs on import, and bonding the exported provider.
 *
 * @module
 */

import { describe, expect, it } from 'vitest'

import { getProviderByName, setProvider } from '@molecule/api-ai'
import { getSecretDefinition } from '@molecule/api-secrets'

import * as barrel from '../index.js'

describe('package barrel', () => {
  it('exports the provider, its factory and class', () => {
    expect(barrel.provider.name).toBe('openrouter')
    expect(typeof barrel.provider.chat).toBe('function')
    expect(barrel.provider).toBeInstanceOf(barrel.OpenRouterAIProvider)
    expect(barrel.createProvider()).toBeInstanceOf(barrel.OpenRouterAIProvider)
  })

  it('exports listModels, the error classes and the defaults', () => {
    expect(typeof barrel.listModels).toBe('function')
    expect(new barrel.OpenRouterApiError(500, undefined, '')).toBeInstanceOf(Error)
    expect(new barrel.OpenRouterResponseError(200, 'bad')).toBeInstanceOf(Error)
    expect(barrel.OPENROUTER_DEFAULT_BASE_URL).toBe('https://openrouter.ai/api/v1')
    expect(barrel.OPENROUTER_DEFAULT_MODEL).toBe('openrouter/auto')
  })

  it('keeps internal modules off the public surface', () => {
    expect(barrel).not.toHaveProperty('openrouterFetch')
    expect(barrel).not.toHaveProperty('buildChatBody')
    expect(barrel).not.toHaveProperty('parseStream')
  })

  it('registers every secret it reads, with the key required and the rest optional', () => {
    expect(
      barrel.aiOpenrouterSecretDefinitions.map((definition) => [
        definition.key,
        definition.required,
      ]),
    ).toEqual([
      ['OPENROUTER_API_KEY', true],
      ['OPENROUTER_MODEL', false],
      ['OPENROUTER_SITE_URL', false],
      ['OPENROUTER_APP_NAME', false],
      ['OPENROUTER_BASE_URL', false],
    ])
    for (const definition of barrel.aiOpenrouterSecretDefinitions) {
      expect(getSecretDefinition(definition.key)).toEqual(definition)
      expect(definition.description).toMatch(/^OpenRouter .+ — .+/)
      expect(definition.helpUrl).toMatch(/^https:\/\/openrouter\.ai\//)
    }
  })

  it('bonds as a named AI provider', () => {
    setProvider('openrouter', barrel.provider)
    expect(getProviderByName('openrouter')).toBe(barrel.provider)
  })
})
