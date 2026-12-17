/**
 * Tests for the self-registered Mux secret definitions.
 */
import { describe, expect, it } from 'vitest'

import { getSecretDefinition } from '@molecule/api-secrets'

import { mediaStreamingMuxSecretDefinitions } from '../secrets.js'

describe('mediaStreamingMuxSecretDefinitions', () => {
  it('declares the two token secrets as required and the rest as optional', () => {
    expect(
      mediaStreamingMuxSecretDefinitions.map(({ key, required }) => ({ key, required })),
    ).toEqual([
      { key: 'MUX_TOKEN_ID', required: true },
      { key: 'MUX_TOKEN_SECRET', required: true },
      { key: 'MUX_WEBHOOK_SECRET', required: false },
      { key: 'MUX_BASE_URL', required: false },
    ])
  })

  it('registers every definition with the runtime secrets registry on import', () => {
    for (const definition of mediaStreamingMuxSecretDefinitions) {
      expect(getSecretDefinition(definition.key)).toEqual(definition)
    }
  })

  it('gives every definition a "Label — instructions" description, a Mux help URL and an example', () => {
    for (const definition of mediaStreamingMuxSecretDefinitions) {
      expect(definition.description).toMatch(/^Mux [^—]+ — \S/)
      expect(definition.helpUrl).toMatch(/^https:\/\/(dashboard|www)\.mux\.com\//)
      expect(definition.example).toBeTruthy()
    }
  })
})
