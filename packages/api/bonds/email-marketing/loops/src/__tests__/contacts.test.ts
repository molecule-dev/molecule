/**
 * Tests for the Loops contact and event operations, through the provider.
 *
 * @module
 */

import { describe, expect, it, vi } from 'vitest'

vi.mock('@molecule/api-analytics', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  trackBondFailure: vi.fn(),
}))

import { trackBondFailure } from '@molecule/api-analytics'
import {
  type MarketingContact,
  MarketingContactNotFoundError,
  type MarketingEvent,
} from '@molecule/api-email-marketing'

import { LoopsApiError, provider } from '../index.js'
import {
  ADA,
  ADA_ID,
  callAt,
  callLines,
  DELETE,
  EVENT,
  FIND,
  found,
  jsonResponse,
  LIST,
  loopsError,
  mockFetch,
  none,
  rejectionOf,
  respondWith,
  UPDATE,
  updated,
  useLoopsTestEnv,
} from './helpers.js'

/** The contact `loopsContact()` maps to. */
const ADA_CONTACT: MarketingContact = {
  id: ADA_ID,
  email: ADA,
  firstName: 'Ada',
  lastName: 'Lovelace',
  status: 'subscribed',
  tags: ['betaTester'],
  properties: {
    source: 'API',
    userGroup: '',
    userId: null,
    planName: 'pro',
    betaTester: true,
  },
}

describe('Loops email-marketing operations', () => {
  useLoopsTestEnv()

  describe('upsertContact', () => {
    it('PUTs the contact fields, tags and properties, then reads the contact back', async () => {
      respondWith(updated(), found())

      const contact = await provider.upsertContact({
        email: ADA,
        firstName: 'Ada',
        lastName: 'Lovelace',
        tags: ['betaTester'],
        properties: { planName: 'pro' },
      })

      expect(contact).toEqual(ADA_CONTACT)
      expect(callLines()).toEqual([UPDATE, FIND])
      expect(callAt(0).body).toEqual({
        email: ADA,
        planName: 'pro',
        betaTester: true,
        firstName: 'Ada',
        lastName: 'Lovelace',
      })
      expect(callAt(1).query).toEqual({ email: ADA })
    })

    it('trims and lower-cases the email and leaves subscribed alone without a status', async () => {
      respondWith(updated(), found())

      await provider.upsertContact({ email: '  Ada@Example.COM ' })

      expect(callAt(0).body).toEqual({ email: ADA })
    })

    it.each([
      ['subscribed', true],
      ['unsubscribed', false],
    ] as const)('writes status %s as subscribed: %s', async (status, subscribed) => {
      respondWith(updated(), found({ subscribed }))

      const contact = await provider.upsertContact({ email: ADA, status })

      expect(callAt(0).body).toEqual({ email: ADA, subscribed })
      expect(contact.status).toBe(status)
    })

    it('adds the contact to the mailing list named by listId', async () => {
      respondWith(updated(), found({ mailingLists: { [LIST]: true } }))

      const contact = await provider.upsertContact({ email: ADA }, LIST)

      expect(callAt(0).body).toEqual({ email: ADA, mailingLists: { [LIST]: true } })
      expect(contact.status).toBe('subscribed')
    })

    it("re-enables subscribed when joining a list with status 'subscribed'", async () => {
      respondWith(updated(), found({ mailingLists: { [LIST]: true } }))

      await provider.upsertContact({ email: ADA, status: 'subscribed' }, LIST)

      expect(callAt(0).body).toEqual({
        email: ADA,
        mailingLists: { [LIST]: true },
        subscribed: true,
      })
    })

    it("only leaves the mailing list with status 'unsubscribed' and a listId", async () => {
      respondWith(updated(), found())

      const contact = await provider.upsertContact({ email: ADA, status: 'unsubscribed' }, LIST)

      expect(callAt(0).body).toEqual({ email: ADA, mailingLists: { [LIST]: false } })
      expect(contact.status).toBe('unsubscribed')
    })

    it('sends Dates as ISO strings and lets Loops text fields through properties', async () => {
      respondWith(updated(), found())

      await provider.upsertContact({
        email: ADA,
        properties: {
          trialEndsAt: new Date('2027-01-01T00:00:00.000Z'),
          seats: 3,
          userId: 'user_42',
          userGroup: 'customers',
          skipped: undefined,
        },
      })

      expect(callAt(0).body).toEqual({
        email: ADA,
        trialEndsAt: '2027-01-01T00:00:00.000Z',
        seats: 3,
        userId: 'user_42',
        userGroup: 'customers',
      })
    })

    it('keeps tag and property names that match Object.prototype members', async () => {
      respondWith(updated(), found())

      await provider.upsertContact({
        email: ADA,
        tags: ['constructor'],
        properties: JSON.parse('{"__proto__":"kept","toString":"kept"}') as Record<string, unknown>,
      })

      const body = callAt(0).body as Record<string, unknown>
      expect(Object.keys(body)).toEqual(['email', '__proto__', 'toString', 'constructor'])
      expect(body.constructor).toBe(true)
    })

    it('reports what it wrote when the read-back misses the contact', async () => {
      respondWith(updated(), none())

      await expect(
        provider.upsertContact({
          email: ADA,
          firstName: 'Ada',
          status: 'subscribed',
          tags: ['betaTester'],
          properties: { planName: 'pro' },
        }),
      ).resolves.toEqual({
        id: ADA_ID,
        email: ADA,
        firstName: 'Ada',
        status: 'subscribed',
        tags: ['betaTester'],
        properties: { planName: 'pro', betaTester: true },
      })
    })

    it.each([
      ['a non-object contact', null, undefined, /contact must be an object/],
      ['a missing email', { firstName: 'Ada' }, undefined, /email must be an email address/],
      ['a malformed email', { email: 'ada@' }, undefined, /email must be an email address/],
      [
        "status 'pending'",
        { email: ADA, status: 'pending' },
        undefined,
        /Loops cannot set status 'pending'/,
      ],
      [
        "status 'cleaned'",
        { email: ADA, status: 'cleaned' },
        undefined,
        /Loops cannot set status 'cleaned'/,
      ],
      [
        'an unknown status',
        { email: ADA, status: 'archived' },
        undefined,
        /'subscribed' or 'unsubscribed'/,
      ],
      [
        'a null property',
        { email: ADA, properties: { planName: null } },
        undefined,
        /cannot clear a property: send ''/,
      ],
      [
        'an object property',
        { email: ADA, properties: { plan: { tier: 1 } } },
        undefined,
        /plan must be a string/,
      ],
      [
        'an Infinity property',
        { email: ADA, properties: { n: Infinity } },
        undefined,
        /n must be a string/,
      ],
      [
        'array properties',
        { email: ADA, properties: [] },
        undefined,
        /contact\.properties must be an object/,
      ],
      [
        'an email property',
        { email: ADA, properties: { email: 'x@y.z' } },
        undefined,
        /properties\.email is a field/,
      ],
      [
        'a subscribed property',
        { email: ADA, properties: { subscribed: true } },
        undefined,
        /subscribed is a field/,
      ],
      [
        'a mailingLists property',
        { email: ADA, properties: { mailingLists: {} } },
        undefined,
        /mailingLists is a field/,
      ],
      [
        'a built-in field as a tag',
        { email: ADA, tags: ['userId'] },
        undefined,
        /'userId', a built-in Loops/,
      ],
      [
        'a tag that properties sets to false',
        { email: ADA, tags: ['vip'], properties: { vip: false } },
        undefined,
        /'vip', which contact\.properties sets/,
      ],
      ['a blank tag', { email: ADA, tags: [' '] }, undefined, /contact\.tags must be an array/],
      [
        'a non-string lastName',
        { email: ADA, lastName: 7 },
        undefined,
        /contact\.lastName must be a string/,
      ],
      ['a blank listId', { email: ADA }, ' ', /listId must be a Loops mailing list id/],
    ])('throws a TypeError for %s without calling Loops', async (_case, input, listId, message) => {
      const error = await rejectionOf(() =>
        provider.upsertContact(input as unknown as MarketingContact, listId),
      )

      expect(error).toBeInstanceOf(TypeError)
      expect((error as Error).message).toMatch(message)
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it('throws Loops rejections without reading back', async () => {
      respondWith(loopsError(400, 'Invalid contact property.'))

      await expect(provider.upsertContact({ email: ADA })).rejects.toMatchObject({
        name: 'LoopsApiError',
        status: 400,
        loopsMessage: 'Invalid contact property.',
      })
      expect(callLines()).toEqual([UPDATE])
    })

    it('rejects an update answer that is not a success', async () => {
      respondWith(jsonResponse(200, { success: false }))

      await expect(provider.upsertContact({ email: ADA })).rejects.toThrow(
        'Loops upsertContact returned a body that is not { success: true, id }',
      )
      expect(vi.mocked(trackBondFailure).mock.calls[0]?.[0]).toMatchObject({
        error: { name: 'LoopsInvalidResponse' },
      })
    })

    it('throws the tagged config error when LOOPS_API_KEY is missing', async () => {
      delete process.env.LOOPS_API_KEY

      await expect(provider.upsertContact({ email: ADA })).rejects.toMatchObject({
        errorKey: 'config.notConfigured',
      })
      expect(mockFetch).not.toHaveBeenCalled()
    })
  })

  describe('getContact', () => {
    it('finds the contact by email and maps it', async () => {
      respondWith(found())

      await expect(provider.getContact(ADA)).resolves.toEqual(ADA_CONTACT)
      expect(callLines()).toEqual([FIND])
      expect(callAt(0).query).toEqual({ email: ADA })
    })

    it('resolves null when Loops finds no contact', async () => {
      respondWith(none())

      await expect(provider.getContact(ADA)).resolves.toBeNull()
    })

    it('matches the email case-insensitively and ignores other contacts', async () => {
      respondWith(
        jsonResponse(200, [
          { id: 'other', email: 'grace@example.com', subscribed: true },
          { id: ADA_ID, email: 'Ada@Example.com', subscribed: true },
        ]),
        jsonResponse(200, [{ id: 'other', email: 'grace@example.com', subscribed: true }]),
      )

      await expect(provider.getContact(ADA)).resolves.toMatchObject({ id: ADA_ID })
      await expect(provider.getContact(ADA)).resolves.toBeNull()
    })

    it.each([
      ['subscribed and on the list', { mailingLists: { [LIST]: true } }, LIST, 'subscribed'],
      ['subscribed but not on the list', { mailingLists: {} }, LIST, 'unsubscribed'],
      [
        'on the list but unsubscribed',
        { subscribed: false, mailingLists: { [LIST]: true } },
        LIST,
        'unsubscribed',
      ],
      ['unsubscribed', { subscribed: false }, undefined, 'unsubscribed'],
      [
        'awaiting double opt-in',
        { subscribed: false, optInStatus: 'pending' },
        undefined,
        'pending',
      ],
      ['awaiting double opt-in for a list', { optInStatus: 'pending' }, LIST, 'pending'],
      [
        'an opt-in that was rejected',
        { subscribed: false, optInStatus: 'rejected' },
        undefined,
        'unsubscribed',
      ],
    ])('reports a contact %s as %s', async (_case, fields, listId, status) => {
      respondWith(found(fields))

      await expect(provider.getContact(ADA, listId)).resolves.toMatchObject({ status })
    })

    it('leaves out empty names', async () => {
      respondWith(found({ firstName: null, lastName: '' }))

      const contact = await provider.getContact(ADA)

      expect(contact).not.toHaveProperty('firstName')
      expect(contact).not.toHaveProperty('lastName')
    })

    it.each([
      ['an object', { contacts: [] }],
      ['a list with a non-contact', [{ email: ADA }]],
    ])('rejects a find answer that is %s', async (_case, body) => {
      respondWith(jsonResponse(200, body))

      await expect(provider.getContact(ADA)).rejects.toThrow(
        'Loops getContact returned a body that is not a list of contacts',
      )
    })
  })

  describe('unsubscribeContact', () => {
    it('clears subscribed on an existing contact', async () => {
      respondWith(found(), updated())

      await expect(provider.unsubscribeContact(ADA)).resolves.toBeUndefined()

      expect(callLines()).toEqual([FIND, UPDATE])
      expect(callAt(1).body).toEqual({ email: ADA, subscribed: false })
    })

    it('removes the contact from the mailing list named by listId only', async () => {
      respondWith(found(), updated())

      await provider.unsubscribeContact(ADA, LIST)

      expect(callAt(1).body).toEqual({ email: ADA, mailingLists: { [LIST]: false } })
    })

    it('never creates a contact for an unknown email', async () => {
      respondWith(none())

      await expect(provider.unsubscribeContact(ADA)).resolves.toBeUndefined()
      expect(callLines()).toEqual([FIND])
    })
  })

  describe('deleteContact', () => {
    it('deletes an existing contact by email', async () => {
      respondWith(found(), jsonResponse(200, { success: true, message: 'Contact deleted.' }))

      await expect(provider.deleteContact(ADA)).resolves.toBeUndefined()

      expect(callLines()).toEqual([FIND, DELETE])
      expect(callAt(1).body).toEqual({ email: ADA })
    })

    it('resolves for an unknown email without a delete call', async () => {
      respondWith(none())

      await expect(provider.deleteContact(ADA)).resolves.toBeUndefined()
      expect(callLines()).toEqual([FIND])
    })

    it('resolves when the contact was deleted between the lookup and the delete', async () => {
      respondWith(found(), loopsError(404, 'Contact not found.'))

      await expect(provider.deleteContact(ADA)).resolves.toBeUndefined()
      expect(trackBondFailure).not.toHaveBeenCalled()
    })

    it('throws other delete failures', async () => {
      respondWith(found(), loopsError(400, 'Invalid email address.'))

      await expect(provider.deleteContact(ADA)).rejects.toBeInstanceOf(LoopsApiError)
    })

    it('refuses a listId instead of deleting the contact from every list', async () => {
      await expect(provider.deleteContact(ADA, LIST)).rejects.toThrow(
        /takes no listId\. To take a contact off one mailing list, call unsubscribeContact/,
      )
      expect(mockFetch).not.toHaveBeenCalled()
    })
  })

  describe('addTags / removeTags', () => {
    it('sets each tag property to true on an existing contact', async () => {
      respondWith(found(), updated())

      await provider.addTags(ADA, ['customer', 'vip', 'customer'])

      expect(callLines()).toEqual([FIND, UPDATE])
      expect(callAt(1).body).toEqual({ email: ADA, customer: true, vip: true })
    })

    it('sets each tag property to false to remove it, ignoring the listId', async () => {
      respondWith(found(), updated())

      await provider.removeTags(ADA, ['vip'], LIST)

      expect(callAt(1).body).toEqual({ email: ADA, vip: false })
    })

    it('addTags rejects with MarketingContactNotFoundError without creating a contact', async () => {
      respondWith(none())

      const error = await rejectionOf(() => provider.addTags(ADA, ['vip']))

      expect(error).toBeInstanceOf(MarketingContactNotFoundError)
      expect(error).toMatchObject({ operation: 'addTags', listId: undefined })
      expect(callLines()).toEqual([FIND])
    })

    it('removeTags resolves for an unknown email without creating a contact', async () => {
      respondWith(none())

      await expect(provider.removeTags(ADA, ['vip'])).resolves.toBeUndefined()
      expect(callLines()).toEqual([FIND])
    })

    it('makes no request for an empty tag list, but still validates its input', async () => {
      await expect(provider.addTags(ADA, [])).resolves.toBeUndefined()
      await expect(provider.addTags('nope', [])).rejects.toThrow(/email must be/)
      await expect(provider.removeTags(ADA, [], ' ')).rejects.toThrow(/listId must be/)
      await expect(provider.addTags(ADA, ['email'])).rejects.toThrow(/a built-in Loops/)

      expect(mockFetch).not.toHaveBeenCalled()
    })
  })

  describe('sendEvent', () => {
    it('posts the event for an existing contact with its properties and idempotency key', async () => {
      respondWith(found(), jsonResponse(200, { success: true }))

      await provider.sendEvent?.({
        email: ADA,
        eventName: 'trialStarted',
        properties: {
          plan: 'pro',
          seats: 3,
          annual: false,
          startedAt: new Date('2026-12-17T10:00:00.000Z'),
          coupon: null,
          referrer: undefined,
        },
        idempotencyKey: 'trial-started-42',
      })

      expect(callLines()).toEqual([FIND, EVENT])
      expect(callAt(1).body).toEqual({
        email: ADA,
        eventName: 'trialStarted',
        eventProperties: {
          plan: 'pro',
          seats: 3,
          annual: false,
          startedAt: '2026-12-17T10:00:00.000Z',
        },
      })
      expect(callAt(1).headers.get('idempotency-key')).toBe('trial-started-42')
    })

    it('sends neither eventProperties nor an Idempotency-Key when there are none', async () => {
      respondWith(found(), jsonResponse(200, { success: true }))

      await provider.sendEvent?.({ email: ADA, eventName: 'loggedIn' })

      expect(callAt(1).body).toEqual({ email: ADA, eventName: 'loggedIn' })
      expect(callAt(1).headers.has('idempotency-key')).toBe(false)
    })

    it('resolves when Loops already processed the idempotency key', async () => {
      respondWith(
        found(),
        loopsError(
          409,
          'Request with idempotency key trial-started-42 has already been processed.',
        ),
      )

      await expect(
        provider.sendEvent?.({
          email: ADA,
          eventName: 'trialStarted',
          idempotencyKey: 'trial-started-42',
        }),
      ).resolves.toBeUndefined()
      expect(trackBondFailure).not.toHaveBeenCalled()
    })

    it('throws a 409 when no idempotency key was sent', async () => {
      respondWith(found(), loopsError(409, 'Conflict.'))

      await expect(
        provider.sendEvent?.({ email: ADA, eventName: 'trialStarted' }),
      ).rejects.toMatchObject({ status: 409 })
    })

    it('rejects with MarketingContactNotFoundError without creating a contact', async () => {
      respondWith(none())

      await expect(
        provider.sendEvent?.({ email: ADA, eventName: 'trialStarted' }),
      ).rejects.toBeInstanceOf(MarketingContactNotFoundError)
      expect(callLines()).toEqual([FIND])
    })

    it('rejects an event answer that is not a success', async () => {
      respondWith(found(), jsonResponse(200, { ok: true }))

      await expect(provider.sendEvent?.({ email: ADA, eventName: 'trialStarted' })).rejects.toThrow(
        'Loops sendEvent returned a body that is not { success: true }',
      )
    })

    it.each([
      ['a blank name', { email: ADA, eventName: ' ' }, /eventName must be a non-blank string/],
      [
        'an empty idempotency key',
        { email: ADA, eventName: 'paid', idempotencyKey: '' },
        /idempotencyKey must be a string of 1–100/,
      ],
      [
        'a 101-character idempotency key',
        { email: ADA, eventName: 'paid', idempotencyKey: 'k'.repeat(101) },
        /1–100/,
      ],
      [
        'an array property',
        { email: ADA, eventName: 'paid', properties: { items: [1] } },
        /items must be a string/,
      ],
      ['a bad email', { email: 'nope', eventName: 'paid' }, /email must be/],
    ])('throws a TypeError for %s without calling Loops', async (_case, event, message) => {
      const error = await rejectionOf(async () => provider.sendEvent?.(event as MarketingEvent))

      expect(error).toBeInstanceOf(TypeError)
      expect((error as Error).message).toMatch(message)
      expect(mockFetch).not.toHaveBeenCalled()
    })
  })
})
