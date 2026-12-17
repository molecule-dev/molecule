/**
 * Tests for the self-registered Ably secret definitions.
 */
import { describe, expect, it } from 'vitest'

import { getSecretDefinition } from '@molecule/api-secrets'

import { realtimeAblySecretDefinitions } from '../secrets.js'

describe('realtimeAblySecretDefinitions', () => {
  it('declares ABLY_API_KEY as required and ABLY_BASE_URL as optional', () => {
    expect(realtimeAblySecretDefinitions.map(({ key, required }) => ({ key, required }))).toEqual([
      { key: 'ABLY_API_KEY', required: true },
      { key: 'ABLY_BASE_URL', required: false },
    ])
  })

  it('registers the definitions with the runtime secrets registry on import', () => {
    expect(getSecretDefinition('ABLY_API_KEY')).toEqual(realtimeAblySecretDefinitions[0])
    expect(getSecretDefinition('ABLY_BASE_URL')).toEqual(realtimeAblySecretDefinitions[1])
  })

  it('gives every definition a description, a help URL and an example', () => {
    for (const definition of realtimeAblySecretDefinitions) {
      expect(definition.description).toBeTruthy()
      expect(definition.helpUrl).toMatch(/^https:\/\/ably\.com\//)
      expect(definition.example).toBeTruthy()
    }
  })
})
