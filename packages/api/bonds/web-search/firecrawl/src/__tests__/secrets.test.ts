/**
 * Tests for the Firecrawl secret definitions and their self-registration.
 *
 * @module
 */

import { describe, expect, it } from 'vitest'

import { getSecretDefinition } from '@molecule/api-secrets'

import { webSearchFirecrawlSecretDefinitions } from '../secrets.js'

describe('webSearchFirecrawlSecretDefinitions', () => {
  it('declares the required API key and the optional base URL', () => {
    expect(webSearchFirecrawlSecretDefinitions).toEqual([
      expect.objectContaining({
        key: 'FIRECRAWL_API_KEY',
        required: true,
        helpUrl: 'https://www.firecrawl.dev/app/api-keys',
        example: 'fc-...',
      }),
      expect.objectContaining({
        key: 'FIRECRAWL_BASE_URL',
        required: false,
        example: 'http://localhost:3002/v1',
      }),
    ])
  })

  it('writes each description as "<Label> — <instructions>"', () => {
    for (const definition of webSearchFirecrawlSecretDefinitions) {
      expect(definition.description).toMatch(/^Firecrawl [^—]+ — \S/)
      expect(definition.helpUrl).toMatch(/^https:\/\//)
    }
  })

  it('registers every definition with the runtime secrets registry on import', () => {
    for (const definition of webSearchFirecrawlSecretDefinitions) {
      expect(getSecretDefinition(definition.key)).toEqual(definition)
    }
  })
})
