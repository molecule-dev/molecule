/**
 * Tests for upsertContact / getContact against the Zendesk users API.
 *
 * @module
 */

import { describe, expect, it, vi } from 'vitest'

vi.mock('@molecule/api-analytics', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  trackBondFailure: vi.fn(),
}))

import type { UpsertSupportContactInput } from '@molecule/api-support'

import { provider, ZendeskApiError } from '../index.js'
import {
  callAt,
  callLines,
  CONTACT_ID,
  errorResponse,
  jsonResponse,
  mockFetch,
  notFound,
  rejectionOf,
  respondWith,
  useZendeskTestEnv,
  zendeskUser,
} from './helpers.js'

/** Zendesk's 422 for creating a user without a name. */
const nameRequired = (): Response =>
  errorResponse(422, 'RecordInvalid', 'Record validation errors', {
    name: [{ description: 'Name:  is too short (minimum is 1 character)', error: 'BlankValue' }],
  })

describe('upsertContact', () => {
  useZendeskTestEnv()

  it('creates or updates the user in one call and maps it to a SupportContact', async () => {
    respondWith(
      jsonResponse(201, {
        user: zendeskUser({ phone: '+14155550100', user_fields: { plan: 'pro', seats: 3 } }),
      }),
    )

    const contact = await provider.upsertContact({
      externalId: 'user_123',
      email: 'ada@example.com',
      name: 'Ada Lovelace',
      phone: '+14155550100',
      customAttributes: { plan: 'pro', seats: 3 },
    })

    expect(callLines()).toEqual(['POST /api/v2/users/create_or_update.json'])
    expect(callAt(0).body).toEqual({
      user: {
        external_id: 'user_123',
        email: 'ada@example.com',
        name: 'Ada Lovelace',
        phone: '+14155550100',
        user_fields: { plan: 'pro', seats: 3 },
      },
    })
    expect(contact).toEqual({
      id: CONTACT_ID,
      externalId: 'user_123',
      email: 'ada@example.com',
      name: 'Ada Lovelace',
      phone: '+14155550100',
      role: 'user',
      customAttributes: { plan: 'pro', seats: 3 },
    })
  })

  it('writes only the fields present (trimmed), keyed by email alone', async () => {
    respondWith(jsonResponse(200, { user: zendeskUser({ external_id: null }) }))

    const contact = await provider.upsertContact({ email: '  ada@example.com ', name: 'Ada' })

    expect(callAt(0).body).toEqual({ user: { email: 'ada@example.com', name: 'Ada' } })
    expect(contact.externalId).toBeUndefined()
  })

  it('never writes role (Zendesk has no leads, and an agent must not be demoted)', async () => {
    respondWith(
      jsonResponse(200, { user: zendeskUser() }),
      jsonResponse(200, { user: zendeskUser() }),
    )

    await provider.upsertContact({ externalId: 'user_123', name: 'Ada', role: 'lead' })
    await provider.upsertContact({ externalId: 'user_123', name: 'Ada', role: 'user' })

    expect(callAt(0).body).toEqual({ user: { external_id: 'user_123', name: 'Ada' } })
    expect(callAt(1).body).toEqual({ user: { external_id: 'user_123', name: 'Ada' } })
  })

  it('reads an agent back without a role', async () => {
    respondWith(jsonResponse(200, { user: zendeskUser({ role: 'agent' }) }))

    const contact = await provider.upsertContact({ email: 'ada@example.com', name: 'Ada' })

    expect(contact.role).toBeUndefined()
  })

  describe('without a name', () => {
    it('updates an existing user without touching its name (one call)', async () => {
      respondWith(jsonResponse(200, { user: zendeskUser({ name: 'Ada King' }) }))

      const contact = await provider.upsertContact({ externalId: 'user_123', phone: '+441234' })

      expect(callLines()).toHaveLength(1)
      expect(callAt(0).body).toEqual({ user: { external_id: 'user_123', phone: '+441234' } })
      expect(contact.name).toBe('Ada King')
    })

    it('creates a new user named after its email when Zendesk requires a name', async () => {
      respondWith(
        nameRequired(),
        jsonResponse(201, { user: zendeskUser({ name: 'ada@example.com' }) }),
      )

      const contact = await provider.upsertContact({
        externalId: 'user_123',
        email: 'ada@example.com',
      })

      expect(callLines()).toEqual([
        'POST /api/v2/users/create_or_update.json',
        'POST /api/v2/users/create_or_update.json',
      ])
      expect(callAt(1).body).toEqual({
        user: { external_id: 'user_123', email: 'ada@example.com', name: 'ada@example.com' },
      })
      expect(contact.name).toBe('ada@example.com')
    })

    it('names a new user after its external id when there is no email', async () => {
      respondWith(nameRequired(), jsonResponse(201, { user: zendeskUser({ name: 'user_123' }) }))

      await provider.upsertContact({ externalId: 'user_123' })

      expect(callAt(1).body).toEqual({ user: { external_id: 'user_123', name: 'user_123' } })
    })

    it('throws any other 422 without retrying', async () => {
      respondWith(
        errorResponse(422, 'RecordInvalid', 'Record validation errors', {
          email: [
            {
              description: 'Email: not-an-email is not properly formatted',
              error: 'InvalidFormat',
            },
          ],
        }),
      )

      const error = await rejectionOf(() => provider.upsertContact({ email: 'not-an-email' }))

      expect(error).toBeInstanceOf(ZendeskApiError)
      expect(error).toMatchObject({
        status: 422,
        code: 'RecordInvalid',
        operation: 'upsertContact',
      })
      expect(mockFetch).toHaveBeenCalledTimes(1)
    })
  })

  it('throws a 422 when a name was given (no retry)', async () => {
    respondWith(nameRequired())

    await expect(
      provider.upsertContact({ email: 'ada@example.com', name: 'Ada' }),
    ).rejects.toMatchObject({ status: 422 })
    expect(mockFetch).toHaveBeenCalledTimes(1)
  })

  it('throws when the response is not a user', async () => {
    respondWith(jsonResponse(200, { job_status: {} }))

    await expect(provider.upsertContact({ email: 'ada@example.com', name: 'Ada' })).rejects.toThrow(
      'Zendesk upsertContact returned a body that is not a user',
    )
  })

  describe('input checks (before any request)', () => {
    it.each([
      ['no key at all', { name: 'Ada' }, /needs externalId \(your user id\) or email/],
      ['a blank external id', { externalId: '  ' }, /externalId must be a non-empty string/],
      ['a non-string email', { email: 42 }, /email must be a non-empty string/],
      ['an unknown role', { email: 'a@b.co', role: 'admin' }, /role must be 'user' or 'lead'/],
      [
        'non-object attributes',
        { email: 'a@b.co', customAttributes: [] },
        /customAttributes must be an object/,
      ],
      ['a non-object input', null, /input must be an object/],
    ])('throws a TypeError for %s', async (_label, input, message) => {
      const error = await rejectionOf(() =>
        provider.upsertContact(input as unknown as UpsertSupportContactInput),
      )

      expect(error).toBeInstanceOf(TypeError)
      expect((error as Error).message).toMatch(message)
      expect(mockFetch).not.toHaveBeenCalled()
    })
  })
})

describe('getContact', () => {
  useZendeskTestEnv()

  it('reads the user by id', async () => {
    respondWith(jsonResponse(200, { user: zendeskUser() }))

    const contact = await provider.getContact(CONTACT_ID)

    expect(callLines()).toEqual([`GET /api/v2/users/${CONTACT_ID}.json`])
    expect(contact).toEqual({
      id: CONTACT_ID,
      externalId: 'user_123',
      email: 'ada@example.com',
      name: 'Ada Lovelace',
      role: 'user',
      customAttributes: {},
    })
  })

  it('resolves null for an unknown id', async () => {
    respondWith(notFound())

    await expect(provider.getContact('999999')).resolves.toBeNull()
  })

  it('resolves null for a deleted user', async () => {
    respondWith(jsonResponse(200, { user: zendeskUser({ active: false }) }))

    await expect(provider.getContact(CONTACT_ID)).resolves.toBeNull()
  })

  it('throws when Zendesk could not answer', async () => {
    respondWith(errorResponse(500, 'InternalError', 'Something went wrong'))

    await expect(provider.getContact(CONTACT_ID)).rejects.toMatchObject({
      status: 500,
      operation: 'getContact',
    })
  })

  it.each([
    ['an email', 'ada@example.com', /not an email address/],
    ['a path', '1/../2', /a string of digits/],
    ['a dotted id', '1.json', /a string of digits/],
    ['a leading zero', '0123', /a string of digits/],
    ['an id past 2^53', '9007199254740993', /a string of digits/],
    ['a number', 421337, /pass String\(421337\)/],
  ])('throws a TypeError for %s before any request', async (_label, id, message) => {
    const error = await rejectionOf(() => provider.getContact(id as unknown as string))

    expect(error).toBeInstanceOf(TypeError)
    expect((error as Error).message).toMatch(message)
    expect(mockFetch).not.toHaveBeenCalled()
  })
})
