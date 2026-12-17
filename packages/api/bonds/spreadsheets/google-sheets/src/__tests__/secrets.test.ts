/**
 * Tests for the self-registered secret definitions.
 *
 * @module
 */

import { describe, expect, it } from 'vitest'

import { getSecretDefinition } from '@molecule/api-secrets'

import { spreadsheetsGoogleSheetsSecretDefinitions } from '../index.js'

describe('Google Sheets secret definitions', () => {
  it('registers every key the bond reads when the package is imported', () => {
    const keys = spreadsheetsGoogleSheetsSecretDefinitions.map((definition) => definition.key)

    expect(keys).toEqual([
      'GOOGLE_SHEETS_SERVICE_ACCOUNT_JSON',
      'GOOGLE_SHEETS_CLIENT_ID',
      'GOOGLE_SHEETS_CLIENT_SECRET',
      'GOOGLE_SHEETS_REFRESH_TOKEN',
      'GOOGLE_SHEETS_BASE_URL',
    ])
    for (const key of keys) {
      expect(getSecretDefinition(key), key).toBeDefined()
    }
  })

  it('requires only the service account key, naming the refresh-token alternative', () => {
    const required = spreadsheetsGoogleSheetsSecretDefinitions.filter(
      (definition) => definition.required !== false,
    )

    expect(required.map((definition) => definition.key)).toEqual([
      'GOOGLE_SHEETS_SERVICE_ACCOUNT_JSON',
    ])
    expect(required[0]?.description).toContain('GOOGLE_SHEETS_REFRESH_TOKEN')
  })

  it('gives every key a description, a help URL and an example', () => {
    for (const definition of spreadsheetsGoogleSheetsSecretDefinitions) {
      expect(definition.description.length, definition.key).toBeGreaterThan(40)
      expect(definition.helpUrl, definition.key).toMatch(/^https:\/\/developers\.google\.com\//)
      expect(definition.example, definition.key).toBeTruthy()
    }
  })

  it('keeps the example key file parseable as JSON', () => {
    const example = spreadsheetsGoogleSheetsSecretDefinitions[0]?.example as string

    expect(JSON.parse(example)).toMatchObject({ type: 'service_account' })
  })
})
