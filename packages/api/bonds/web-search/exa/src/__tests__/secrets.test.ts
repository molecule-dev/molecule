/**
 * Tests for the Exa secret definitions and their self-registration.
 *
 * @module
 */

import { describe, expect, it } from 'vitest'

import { getSecretDefinition } from '@molecule/api-secrets'

import { webSearchExaSecretDefinitions } from '../secrets.js'

describe('webSearchExaSecretDefinitions', () => {
  it('declares EXA_API_KEY as required and EXA_BASE_URL as optional', () => {
    expect(webSearchExaSecretDefinitions.map(({ key, required }) => ({ key, required }))).toEqual([
      { key: 'EXA_API_KEY', required: true },
      { key: 'EXA_BASE_URL', required: false },
    ])
  })

  it('gives every definition a "<Label> — <instructions>" description, help URL and example', () => {
    for (const definition of webSearchExaSecretDefinitions) {
      expect(definition.description).toMatch(/^Exa .+ — .+/)
      expect(definition.helpUrl).toMatch(/^https:\/\//)
      expect(definition.example).toBeTruthy()
    }
  })

  it('registers the definitions with the runtime secrets registry at import', () => {
    expect(getSecretDefinition('EXA_API_KEY')).toEqual(webSearchExaSecretDefinitions[0])
    expect(getSecretDefinition('EXA_BASE_URL')).toEqual(webSearchExaSecretDefinitions[1])
  })
})
