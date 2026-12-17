/**
 * Tests for the Cal.com secret definitions and their self-registration.
 *
 * @module
 */

import { describe, expect, it } from 'vitest'

import { getSecretDefinition } from '@molecule/api-secrets'

import { schedulingCalcomSecretDefinitions } from '../index.js'

describe('Cal.com secret definitions', () => {
  it('defines the API key as required and the webhook secret and base URL as optional', () => {
    expect(
      schedulingCalcomSecretDefinitions.map(({ key, required }) => ({ key, required })),
    ).toEqual([
      { key: 'CALCOM_API_KEY', required: true },
      { key: 'CALCOM_WEBHOOK_SECRET', required: false },
      { key: 'CALCOM_BASE_URL', required: false },
    ])
  })

  it('gives every secret a description and an https help URL', () => {
    for (const definition of schedulingCalcomSecretDefinitions) {
      expect(definition.description.length).toBeGreaterThan(20)
      expect(definition.helpUrl).toMatch(/^https:\/\//)
    }
  })

  it('registers every definition with the runtime secrets registry on import', () => {
    for (const definition of schedulingCalcomSecretDefinitions) {
      expect(getSecretDefinition(definition.key)).toEqual(definition)
    }
  })
})
