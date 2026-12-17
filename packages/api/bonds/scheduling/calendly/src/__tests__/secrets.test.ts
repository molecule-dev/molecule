/**
 * Tests for the Calendly secret definitions and their self-registration.
 *
 * @module
 */

import { describe, expect, it } from 'vitest'

import { getSecretDefinition } from '@molecule/api-secrets'

import { schedulingCalendlySecretDefinitions } from '../index.js'

describe('Calendly secret definitions', () => {
  it('defines the access token as required and the user URI, signing key and base URL as optional', () => {
    expect(
      schedulingCalendlySecretDefinitions.map(({ key, required }) => ({ key, required })),
    ).toEqual([
      { key: 'CALENDLY_ACCESS_TOKEN', required: true },
      { key: 'CALENDLY_USER_URI', required: false },
      { key: 'CALENDLY_WEBHOOK_SIGNING_KEY', required: false },
      { key: 'CALENDLY_BASE_URL', required: false },
    ])
  })

  it('gives every secret a description and an https help URL', () => {
    for (const definition of schedulingCalendlySecretDefinitions) {
      expect(definition.description.length).toBeGreaterThan(20)
      expect(definition.helpUrl).toMatch(/^https:\/\//)
    }
  })

  it('names every scope the token needs', () => {
    const token = schedulingCalendlySecretDefinitions[0]
    for (const scope of [
      'users:read',
      'event_types:read',
      'scheduled_events:read',
      'scheduled_events:write',
      'scheduling_links:write',
    ]) {
      expect(token?.description).toContain(scope)
    }
  })

  it('registers every definition with the runtime secrets registry on import', () => {
    for (const definition of schedulingCalendlySecretDefinitions) {
      expect(getSecretDefinition(definition.key)).toEqual(definition)
    }
  })
})
