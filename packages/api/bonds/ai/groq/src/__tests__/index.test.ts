/**
 * Tests for the package's public surface: the barrel and its secret registration.
 *
 * @module
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { AIProvider } from '@molecule/api-ai'
import { getSecretDefinition } from '@molecule/api-secrets'

import * as groq from '../index.js'
import { mockFetch, setupEnvironment } from './helpers.js'

let restoreEnvironment: () => void

beforeEach(() => {
  vi.resetAllMocks()
  restoreEnvironment = setupEnvironment()
})

afterEach(() => {
  restoreEnvironment()
})

describe('public exports', () => {
  it('exports exactly the documented surface', () => {
    expect(Object.keys(groq).sort()).toEqual([
      'GROQ_DEFAULT_BASE_URL',
      'GROQ_DEFAULT_MODEL',
      'GroqAIProvider',
      'GroqApiError',
      'aiGroqSecretDefinitions',
      'createProvider',
      'listModels',
      'provider',
    ])
  })

  it('exports the default base URL and model as constants', () => {
    expect(groq.GROQ_DEFAULT_BASE_URL).toBe('https://api.groq.com/openai/v1')
    expect(groq.GROQ_DEFAULT_MODEL).toBe('openai/gpt-oss-120b')
  })

  it('exports a provider that satisfies AIProvider', () => {
    const provider: AIProvider = groq.provider

    expect(provider).toBeInstanceOf(groq.GroqAIProvider)
    expect(provider.name).toBe('groq')
    expect(typeof provider.chat).toBe('function')
    expect(provider.estimateImageInputTokens).toBeUndefined()
  })

  it('creates providers that are independent instances', () => {
    const first = groq.createProvider({ apiKey: 'a' })
    const second = groq.createProvider()

    expect(first).toBeInstanceOf(groq.GroqAIProvider)
    expect(second).toBeInstanceOf(groq.GroqAIProvider)
    expect(first).not.toBe(second)
    expect(first).not.toBe(groq.provider)
  })

  it('reads no secret and sends nothing when imported or constructed', () => {
    delete process.env.GROQ_API_KEY

    expect(() => groq.createProvider()).not.toThrow()
    expect(() => new groq.GroqAIProvider()).not.toThrow()
    expect(mockFetch).not.toHaveBeenCalled()
  })

  it('exports GroqApiError as an Error subclass', () => {
    const error = new groq.GroqApiError(404, { code: 'model_not_found' }, '')

    expect(error).toBeInstanceOf(Error)
    expect(error.name).toBe('GroqApiError')
    expect(error.message).toBe('Groq API error 404 (model_not_found): no response body')
  })
})

describe('secret registration', () => {
  it('defines the three secrets with a description, help URL and example each', () => {
    expect(groq.aiGroqSecretDefinitions.map((definition) => definition.key)).toEqual([
      'GROQ_API_KEY',
      'GROQ_MODEL',
      'GROQ_BASE_URL',
    ])
    expect(groq.aiGroqSecretDefinitions.map((definition) => definition.required)).toEqual([
      true,
      false,
      false,
    ])
    for (const definition of groq.aiGroqSecretDefinitions) {
      expect(definition.description).toMatch(/^Groq [^—]+ — \S/)
      expect(definition.helpUrl).toMatch(/^https:\/\/console\.groq\.com\//)
      expect(definition.example).toBeTruthy()
    }
  })

  it('registers them in the @molecule/api-secrets registry on import', () => {
    for (const definition of groq.aiGroqSecretDefinitions) {
      expect(getSecretDefinition(definition.key)).toEqual(definition)
    }
  })
})
