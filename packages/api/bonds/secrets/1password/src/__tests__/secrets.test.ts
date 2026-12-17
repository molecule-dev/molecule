/**
 * Tests for secret registration and the package barrel.
 */
import { describe, expect, it } from 'vitest'

import { getSecretDefinition } from '@molecule/api-secrets'

import * as barrel from '../index.js'
import { secrets1passwordSecretDefinitions } from '../secrets.js'

describe('secret definitions', () => {
  it('declares the three required Connect settings in the fleet format', () => {
    expect(secrets1passwordSecretDefinitions.map((definition) => definition.key)).toEqual([
      'OP_CONNECT_HOST',
      'OP_CONNECT_TOKEN',
      'OP_CONNECT_VAULT',
    ])
    for (const definition of secrets1passwordSecretDefinitions) {
      expect(definition.required).toBe(true)
      expect(definition.description).toMatch(/^1Password [^—]+ — \S/)
      expect(definition.helpUrl).toMatch(/^https:\/\/developer\.1password\.com\//)
      expect(definition.example).toBeTruthy()
    }
  })

  it('registers them with the runtime secrets registry on import', () => {
    for (const definition of secrets1passwordSecretDefinitions) {
      expect(getSecretDefinition(definition.key)).toEqual(definition)
    }
  })
})

describe('package barrel', () => {
  it('exports the provider, its factory, errors, constants and secret definitions', () => {
    expect(barrel.provider.name).toBe('1password')
    expect(typeof barrel.createOnePasswordProvider).toBe('function')
    expect(barrel.ONEPASSWORD_CONNECT_API_PATH).toBe('/v1')
    expect(barrel.ONEPASSWORD_CONNECT_TIMEOUT_MS).toBe(10_000)
    expect(barrel.secrets1passwordSecretDefinitions).toBe(secrets1passwordSecretDefinitions)
    for (const ErrorClass of [
      barrel.OnePasswordApiError,
      barrel.OnePasswordConfigError,
      barrel.OnePasswordLookupError,
      barrel.OnePasswordNetworkError,
      barrel.OnePasswordResponseError,
    ]) {
      expect(ErrorClass.prototype).toBeInstanceOf(Error)
    }
  })

  it('does not expose the internal HTTP client', () => {
    expect(barrel).not.toHaveProperty('connectRequest')
    expect(barrel).not.toHaveProperty('resolveConnection')
  })
})
