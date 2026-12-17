/**
 * Tests for the Intercom contact operations: upsert matching, the 409 race, mapping and getContact.
 *
 * @module
 */

import { describe, expect, it, vi } from 'vitest'

vi.mock('@molecule/api-analytics', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  trackBondFailure: vi.fn(),
}))

import { trackBondFailure } from '@molecule/api-analytics'

import { IntercomApiError, provider } from '../index.js'
import {
  callAt,
  callLines,
  CONTACT_ID,
  errorResponse,
  intercomContact,
  jsonResponse,
  mockFetch,
  rejectionOf,
  respondWith,
  useIntercomTestEnv,
} from './helpers.js'

/**
 * Builds a contact search result.
 * @param contacts - The contacts found.
 * @returns The response.
 */
const searchResult = (...contacts: Record<string, unknown>[]): Response =>
  jsonResponse(200, { type: 'list', data: contacts, total_count: contacts.length })

describe('upsertContact', () => {
  useIntercomTestEnv()

  it('updates the contact found by externalId with only the fields given', async () => {
    respondWith(
      searchResult(intercomContact()),
      jsonResponse(200, intercomContact({ name: 'Ada L.' })),
    )

    const contact = await provider.upsertContact({ externalId: 'user_123', name: 'Ada L.' })

    expect(callLines()).toEqual(['POST /contacts/search', `PUT /contacts/${CONTACT_ID}`])
    expect(callAt(0).body).toEqual({
      query: { field: 'external_id', operator: '=', value: 'user_123' },
      pagination: { per_page: 50 },
    })
    expect(callAt(1).body).toEqual({ external_id: 'user_123', name: 'Ada L.' })
    expect(contact).toEqual({
      id: CONTACT_ID,
      externalId: 'user_123',
      email: 'ada@example.com',
      name: 'Ada L.',
      role: 'user',
      customAttributes: {},
    })
  })

  it('matches on externalId even when an email is also given', async () => {
    respondWith(searchResult(intercomContact()), jsonResponse(200, intercomContact()))

    await provider.upsertContact({ externalId: 'user_123', email: 'new@example.com' })

    expect(callAt(0).body).toMatchObject({ query: { field: 'external_id', value: 'user_123' } })
    expect(callAt(1).body).toEqual({ external_id: 'user_123', email: 'new@example.com' })
  })

  it('ignores a search hit whose external_id is not exactly the key and creates the contact', async () => {
    respondWith(
      searchResult(intercomContact({ external_id: 'USER_123' })),
      jsonResponse(200, intercomContact()),
    )

    await provider.upsertContact({ externalId: 'user_123' })

    expect(callLines()).toEqual(['POST /contacts/search', 'POST /contacts'])
  })

  it('matches on email (case-insensitively) among users when there is no externalId', async () => {
    respondWith(
      searchResult(
        intercomContact({ id: 'aaaaaaaaaaaaaaaaaaaaaaaa', role: 'lead', email: 'ada@example.com' }),
        intercomContact({ email: 'Ada@Example.com' }),
      ),
      jsonResponse(200, intercomContact()),
    )

    await provider.upsertContact({ email: 'ada@example.com', phone: '+14155550100' })

    expect(callAt(0).body).toMatchObject({
      query: { field: 'email', operator: '=', value: 'ada@example.com' },
    })
    expect(callLines()[1]).toBe(`PUT /contacts/${CONTACT_ID}`)
    expect(callAt(1).body).toEqual({ email: 'ada@example.com', phone: '+14155550100' })
  })

  it('matches a lead by email only when role is lead', async () => {
    const leadId = 'bbbbbbbbbbbbbbbbbbbbbbbb'
    respondWith(
      searchResult(intercomContact(), intercomContact({ id: leadId, role: 'lead' })),
      jsonResponse(200, intercomContact({ id: leadId, role: 'lead' })),
    )

    const contact = await provider.upsertContact({ email: 'ada@example.com', role: 'lead' })

    expect(callLines()[1]).toBe(`PUT /contacts/${leadId}`)
    expect(callAt(1).body).toEqual({ role: 'lead', email: 'ada@example.com' })
    expect(contact.role).toBe('lead')
  })

  it('creates a user (the default role) when only a lead has the email', async () => {
    respondWith(
      searchResult(intercomContact({ role: 'lead' })),
      jsonResponse(200, intercomContact({ id: 'cccccccccccccccccccccccc' })),
    )

    const contact = await provider.upsertContact({ email: 'ada@example.com' })

    expect(callLines()).toEqual(['POST /contacts/search', 'POST /contacts'])
    expect(callAt(1).body).toEqual({ email: 'ada@example.com', role: 'user' })
    expect(contact.id).toBe('cccccccccccccccccccccccc')
  })

  it('creates the contact with every field given when nothing matches', async () => {
    respondWith(
      searchResult(),
      jsonResponse(
        200,
        intercomContact({ phone: '+14155550100', custom_attributes: { plan_tier: 'pro' } }),
      ),
    )

    const contact = await provider.upsertContact({
      externalId: 'user_123',
      email: 'ada@example.com',
      name: 'Ada Lovelace',
      phone: '+14155550100',
      customAttributes: { plan_tier: 'pro' },
    })

    expect(callAt(1).body).toEqual({
      role: 'user',
      external_id: 'user_123',
      email: 'ada@example.com',
      name: 'Ada Lovelace',
      phone: '+14155550100',
      custom_attributes: { plan_tier: 'pro' },
    })
    expect(contact).toEqual({
      id: CONTACT_ID,
      externalId: 'user_123',
      email: 'ada@example.com',
      name: 'Ada Lovelace',
      phone: '+14155550100',
      role: 'user',
      customAttributes: { plan_tier: 'pro' },
    })
  })

  it('trims the key fields before matching and writing', async () => {
    respondWith(searchResult(), jsonResponse(200, intercomContact()))

    await provider.upsertContact({ externalId: '  user_123 ', email: ' ada@example.com ' })

    expect(callAt(0).body).toMatchObject({ query: { value: 'user_123' } })
    expect(callAt(1).body).toMatchObject({ external_id: 'user_123', email: 'ada@example.com' })
  })

  it('updates the contact a 409 names when search had not indexed it yet', async () => {
    const existing = 'dddddddddddddddddddddddd'
    respondWith(
      searchResult(),
      errorResponse(
        409,
        'conflict',
        `A contact matching those details already exists with id=${existing}`,
      ),
      jsonResponse(200, intercomContact({ id: existing })),
    )

    const contact = await provider.upsertContact({ externalId: 'user_123', name: 'Ada' })

    expect(callLines()).toEqual([
      'POST /contacts/search',
      'POST /contacts',
      `PUT /contacts/${existing}`,
    ])
    expect(callAt(2).body).toEqual({ external_id: 'user_123', name: 'Ada' })
    expect(contact.id).toBe(existing)
    expect(trackBondFailure).not.toHaveBeenCalled()
  })

  it('throws (and tracks) a 409 that names no contact', async () => {
    respondWith(searchResult(), errorResponse(409, 'conflict', 'Conflict'))

    const error = await rejectionOf(() => provider.upsertContact({ email: 'ada@example.com' }))

    expect(error).toBeInstanceOf(IntercomApiError)
    expect(error).toMatchObject({
      status: 409,
      code: 'conflict',
      requestId: '000ifl5mf6h1sefbhv80',
      operation: 'upsertContact',
    })
    expect((error as Error).message).toBe(
      'Intercom API error 409 (conflict) during upsertContact: Conflict',
    )
    expect(trackBondFailure).toHaveBeenCalledWith({
      bond: 'support-intercom',
      operation: 'upsertContact',
      error: { name: 'IntercomHttp409' },
      detail: 'conflict',
    })
  })

  it('throws a 409 with no error body as a plain 409', async () => {
    respondWith(searchResult(), jsonResponse(409))

    await expect(provider.upsertContact({ email: 'ada@example.com' })).rejects.toThrow(
      /^Intercom API error 409 during upsertContact$/,
    )
  })

  it('propagates a rejected create (e.g. an undefined custom attribute)', async () => {
    respondWith(
      searchResult(),
      errorResponse(400, 'parameter_invalid', "Custom attribute 'plan_tier' does not exist"),
    )

    await expect(
      provider.upsertContact({ email: 'ada@example.com', customAttributes: { plan_tier: 'pro' } }),
    ).rejects.toMatchObject({ status: 400, code: 'parameter_invalid' })
  })

  it('throws when the search answer is not a contact list', async () => {
    respondWith(jsonResponse(200, { type: 'list' }))

    await expect(provider.upsertContact({ email: 'ada@example.com' })).rejects.toThrow(
      'Intercom upsertContact returned a body that is not a contact list',
    )
  })

  it('throws when the write answer is not a contact', async () => {
    respondWith(searchResult(), jsonResponse(200, { type: 'contact' }))

    await expect(provider.upsertContact({ email: 'ada@example.com' })).rejects.toThrow(
      'Intercom upsertContact returned a body that is not a contact',
    )
  })

  describe('input validation (no request is sent)', () => {
    it.each([
      ['no key', {}],
      ['only a name', { name: 'Ada' }],
    ])('rejects input with %s, naming the duplicate risk', async (_label, input) => {
      await expect(provider.upsertContact(input)).rejects.toThrow(
        /needs externalId \(your user id\) or email/,
      )
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it.each([
      ['an empty externalId', { externalId: '' }, /externalId must be a non-empty string/],
      ['a blank email', { email: '   ' }, /email must be a non-empty string/],
      ['a numeric name', { email: 'a@b.co', name: 42 }, /name must be a non-empty string/],
      ['an unknown role', { email: 'a@b.co', role: 'visitor' }, /role must be 'user' or 'lead'/],
      [
        'array custom attributes',
        { email: 'a@b.co', customAttributes: [] },
        /customAttributes must be an object/,
      ],
    ])('throws a TypeError for %s', async (_label, input, message) => {
      const error = await rejectionOf(() =>
        provider.upsertContact(input as unknown as Parameters<typeof provider.upsertContact>[0]),
      )

      expect(error).toBeInstanceOf(TypeError)
      expect((error as Error).message).toMatch(message)
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it('throws a TypeError for input that is not an object', async () => {
      await expect(
        provider.upsertContact(null as unknown as Parameters<typeof provider.upsertContact>[0]),
      ).rejects.toThrow(new TypeError('upsertContact input must be an object'))
    })
  })
})

describe('getContact', () => {
  useIntercomTestEnv()

  it('reads the contact by id and maps it, leaving out empty fields', async () => {
    respondWith(
      jsonResponse(
        200,
        intercomContact({
          external_id: null,
          email: '',
          name: null,
          role: 'lead',
          custom_attributes: null,
        }),
      ),
    )

    const contact = await provider.getContact(CONTACT_ID)

    expect(callLines()).toEqual([`GET /contacts/${CONTACT_ID}`])
    expect(contact).toEqual({ id: CONTACT_ID, role: 'lead' })
  })

  it('resolves null when Intercom has no contact with that id', async () => {
    respondWith(errorResponse(404, 'not_found', 'User Not Found'))

    await expect(provider.getContact(CONTACT_ID)).resolves.toBeNull()
    expect(trackBondFailure).not.toHaveBeenCalled()
  })

  it('throws when Intercom could not answer', async () => {
    respondWith(errorResponse(500, 'server_error', 'Server Error'))

    await expect(provider.getContact(CONTACT_ID)).rejects.toMatchObject({ status: 500 })
  })

  it('throws when the body is not a contact', async () => {
    respondWith(jsonResponse(200, []))

    await expect(provider.getContact(CONTACT_ID)).rejects.toBeInstanceOf(IntercomApiError)
  })

  it('throws a TypeError naming the mistake for an email passed as an id', async () => {
    await expect(provider.getContact('ada@example.com')).rejects.toThrow(
      /must be an Intercom id, not an email address/,
    )
    expect(mockFetch).not.toHaveBeenCalled()
  })

  it.each(['', '../admins', 'a/b', 'a%2Fb', 'a?b=c'])(
    'throws a TypeError for a path-changing id %j without calling Intercom',
    async (id) => {
      await expect(provider.getContact(id)).rejects.toBeInstanceOf(TypeError)
      expect(mockFetch).not.toHaveBeenCalled()
    },
  )
})
