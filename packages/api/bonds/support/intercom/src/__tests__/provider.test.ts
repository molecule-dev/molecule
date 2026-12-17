/**
 * Tests for the provider object, bonding it through `@molecule/api-support`, the secret
 * definitions, and the package's runtime surface.
 *
 * @module
 */

import { afterEach, describe, expect, it } from 'vitest'

import { unbond } from '@molecule/api-bond'
import { getSecretDefinition } from '@molecule/api-secrets'
import * as support from '@molecule/api-support'

import * as intercom from '../index.js'
import { createProvider, provider, supportIntercomSecretDefinitions } from '../index.js'
import {
  CONTACT_ID,
  intercomContact,
  jsonResponse,
  respondWith,
  useIntercomTestEnv,
} from './helpers.js'

describe('provider', () => {
  useIntercomTestEnv()

  afterEach(() => {
    unbond(support.BOND_TYPE)
  })

  it("implements every SupportProvider method and is named 'intercom'", () => {
    expect(provider.name).toBe('intercom')
    expect(createProvider().name).toBe('intercom')
    for (const method of [
      'upsertContact',
      'getContact',
      'createConversation',
      'getConversation',
      'replyToConversation',
      'closeConversation',
    ] as const) {
      expect(typeof provider[method]).toBe('function')
    }
  })

  it('works through the @molecule/api-support convenience functions once bonded', async () => {
    support.setProvider(provider)
    respondWith(jsonResponse(200, intercomContact()))

    expect(support.requireProvider().name).toBe('intercom')
    await expect(support.getContact(CONTACT_ID)).resolves.toMatchObject({ id: CONTACT_ID })
  })
})

describe('secret definitions', () => {
  it('registers every Intercom secret at import time, only the access token required', () => {
    expect(
      supportIntercomSecretDefinitions.map((definition) => [definition.key, definition.required]),
    ).toEqual([
      ['INTERCOM_ACCESS_TOKEN', true],
      ['INTERCOM_CLIENT_SECRET', false],
      ['INTERCOM_IDENTITY_SECRET', false],
      ['INTERCOM_BASE_URL', false],
    ])
    for (const definition of supportIntercomSecretDefinitions) {
      expect(getSecretDefinition(definition.key)).toMatchObject({ key: definition.key })
      expect(definition.helpUrl).toMatch(/^https:\/\//)
      expect(definition.description).not.toBe('')
    }
  })
})

describe('@molecule/api-support-intercom barrel', () => {
  it('exports exactly the documented runtime surface', () => {
    expect(Object.keys(intercom).sort()).toEqual([
      'INTERCOM_API_VERSION',
      'INTERCOM_DEFAULT_BASE_URL',
      'INTERCOM_SIGNATURE_256_HEADER',
      'INTERCOM_SIGNATURE_HEADER',
      'INTERCOM_TIMEOUT_MS',
      'IntercomApiError',
      'createIdentityVerificationHash',
      'createProvider',
      'intercomRequest',
      'provider',
      'supportIntercomSecretDefinitions',
      'verifyWebhookSignature',
    ])
  })
})
