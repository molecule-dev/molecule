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

import * as zendesk from '../index.js'
import {
  createProvider,
  provider,
  supportZendeskSecretDefinitions,
  ZENDESK_SUBDOMAIN_PATTERN,
} from '../index.js'
import { CONTACT_ID, jsonResponse, respondWith, useZendeskTestEnv, zendeskUser } from './helpers.js'

describe('provider', () => {
  useZendeskTestEnv()

  afterEach(() => {
    unbond(support.BOND_TYPE)
  })

  it("implements every SupportProvider method and is named 'zendesk'", () => {
    expect(provider.name).toBe('zendesk')
    expect(createProvider().name).toBe('zendesk')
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

  it('refuses an adminId that is not a Zendesk user id', () => {
    expect(() => createProvider({ adminId: 'grace@acme.com' })).toThrow(TypeError)
    expect(() => createProvider({ adminId: '12/34' })).toThrow(/a string of digits/)
  })

  it('works through the @molecule/api-support convenience functions once bonded', async () => {
    support.setProvider(provider)
    respondWith(jsonResponse(200, { user: zendeskUser() }))

    expect(support.requireProvider().name).toBe('zendesk')
    await expect(support.getContact(CONTACT_ID)).resolves.toMatchObject({ id: CONTACT_ID })
  })
})

describe('secret definitions', () => {
  it('registers every Zendesk setting at import time with the documented requirement', () => {
    expect(
      supportZendeskSecretDefinitions.map((definition) => [definition.key, definition.required]),
    ).toEqual([
      ['ZENDESK_SUBDOMAIN', true],
      ['ZENDESK_EMAIL', true],
      ['ZENDESK_API_TOKEN', true],
      ['ZENDESK_ACCESS_TOKEN', false],
      ['ZENDESK_WEBHOOK_SECRET', false],
      ['ZENDESK_BASE_URL', false],
    ])
    for (const definition of supportZendeskSecretDefinitions) {
      expect(getSecretDefinition(definition.key)).toMatchObject({ key: definition.key })
      expect(definition.helpUrl).toMatch(/^https:\/\//)
      expect(definition.description).not.toBe('')
    }
  })

  it('validates ZENDESK_SUBDOMAIN with the same rule the client enforces', () => {
    const definition = supportZendeskSecretDefinitions.find(
      (entry) => entry.key === 'ZENDESK_SUBDOMAIN',
    )
    const pattern = new RegExp(definition?.pattern ?? '(?!)')
    for (const value of ['acme', 'ACME', 'a', 'acme-eu', `a${'-b'.repeat(30)}-c`]) {
      expect([value, pattern.test(value)]).toEqual([value, ZENDESK_SUBDOMAIN_PATTERN.test(value)])
      expect(pattern.test(value)).toBe(true)
    }
    for (const value of [
      'acme.zendesk.com',
      'evil.example#',
      '-acme',
      'acme-',
      'a'.repeat(64),
      '',
    ]) {
      expect([value, pattern.test(value)]).toEqual([value, ZENDESK_SUBDOMAIN_PATTERN.test(value)])
      expect(pattern.test(value)).toBe(false)
    }
  })
})

describe('@molecule/api-support-zendesk barrel', () => {
  it('exports exactly the documented runtime surface', () => {
    expect(Object.keys(zendesk).sort()).toEqual([
      'ZENDESK_COMMENT_PAGE_LIMIT',
      'ZENDESK_SIGNATURE_HEADER',
      'ZENDESK_SIGNATURE_TIMESTAMP_HEADER',
      'ZENDESK_SUBDOMAIN_PATTERN',
      'ZENDESK_TIMEOUT_MS',
      'ZENDESK_WEBHOOK_TOLERANCE_SECONDS',
      'ZendeskApiError',
      'createProvider',
      'provider',
      'supportZendeskSecretDefinitions',
      'verifyWebhookSignature',
      'zendeskRequest',
    ])
  })
})
