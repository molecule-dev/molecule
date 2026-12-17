/**
 * Tests for the Mailchimp audience-member operations, through the provider.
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
  type EmailMarketingProvider,
  type MarketingContact,
  MarketingContactNotFoundError,
} from '@molecule/api-email-marketing'

import { createProvider, MailchimpApiError } from '../index.js'
import {
  ADA,
  ADA_HASH,
  callAt,
  callLines,
  jsonResponse,
  LIST_ID,
  LIST_PATH,
  listFound,
  member,
  MEMBER_PATH,
  mockFetch,
  notFound,
  problem,
  rejectionOf,
  respondWith,
  useMailchimpTestEnv,
} from './helpers.js'

/** The contact `member()` maps to. */
const ADA_CONTACT: MarketingContact = {
  id: ADA_HASH,
  email: ADA,
  firstName: 'Ada',
  lastName: 'Lovelace',
  status: 'subscribed',
  tags: ['signup-2026'],
  properties: { PLAN: 'pro', PHONE: '' },
}

/** Path of the test contact in another audience. */
const OTHER_LIST = 'f6e5d4c3b2'
const OTHER_MEMBER_PATH = `/3.0/lists/${OTHER_LIST}/members/${ADA_HASH}`

/**
 * Builds `count` tags named `tag-0` … `tag-<count-1>`, starting at `from`.
 * @param from - The first index.
 * @param count - How many tags.
 * @returns The tags as Mailchimp lists them.
 */
const tagPage = (from: number, count: number): Array<{ id: number; name: string }> =>
  Array.from({ length: count }, (_unused, index) => ({
    id: from + index,
    name: `tag-${from + index}`,
  }))

describe('Mailchimp email-marketing operations', () => {
  useMailchimpTestEnv()

  /**
   * A new provider, so no audience is known yet.
   * @returns The provider.
   */
  const fresh = (): EmailMarketingProvider => createProvider()

  describe('upsertContact', () => {
    it('PUTs the member by subscriber hash with status_if_new and merge fields, and maps the result', async () => {
      respondWith(jsonResponse(200, member()))

      const contact = await fresh().upsertContact({
        email: ADA,
        firstName: 'Ada',
        lastName: 'Lovelace',
        properties: { PLAN: 'pro' },
      })

      expect(contact).toEqual(ADA_CONTACT)
      expect(callLines()).toEqual([`PUT ${MEMBER_PATH}`])
      const call = callAt(0)
      expect(call.query).toEqual({ skip_merge_validation: 'true' })
      expect(call.body).toEqual({
        email_address: ADA,
        status_if_new: 'subscribed',
        merge_fields: { PLAN: 'pro', FNAME: 'Ada', LNAME: 'Lovelace' },
      })
    })

    it('trims and lower-cases the email before hashing and sending it', async () => {
      respondWith(jsonResponse(200, member()))

      await fresh().upsertContact({ email: '  Ada@Example.COM ' })

      expect(callAt(0).path).toBe(MEMBER_PATH)
      expect(callAt(0).body).toEqual({ email_address: ADA, status_if_new: 'subscribed' })
    })

    it('sends an explicit status as both status and status_if_new', async () => {
      respondWith(jsonResponse(200, member({ status: 'pending' })))

      const contact = await fresh().upsertContact({ email: ADA, status: 'pending' })

      expect(callAt(0).body).toEqual({
        email_address: ADA,
        status_if_new: 'pending',
        status: 'pending',
      })
      expect(contact.status).toBe('pending')
    })

    it('clears a merge field for null, skips undefined, and lets the typed names win', async () => {
      respondWith(jsonResponse(200, member()))

      await fresh().upsertContact({
        email: ADA,
        firstName: 'Ada',
        properties: { FNAME: 'Ignored', BIRTHDAY: null, PHONE: undefined, SEATS: 3 },
      })

      expect(callAt(0).body).toMatchObject({
        merge_fields: { FNAME: 'Ada', BIRTHDAY: '', SEATS: 3 },
      })
      expect(callAt(0).body).not.toHaveProperty('merge_fields.PHONE')
    })

    it('keeps merge tags that match Object.prototype members', async () => {
      respondWith(jsonResponse(200, member()))

      await fresh().upsertContact({
        email: ADA,
        properties: JSON.parse('{"__proto__":"kept","constructor":"kept"}') as Record<
          string,
          unknown
        >,
      })

      const body = callAt(0).body as { merge_fields: Record<string, unknown> }
      expect(Object.keys(body.merge_fields)).toEqual(['__proto__', 'constructor'])
    })

    it('adds tags through the tags endpoint after the write and returns every tag', async () => {
      respondWith(jsonResponse(200, member()), jsonResponse(204))

      const contact = await fresh().upsertContact({
        email: ADA,
        tags: ['beta', 'signup-2026', 'beta'],
      })

      expect(callLines()).toEqual([`PUT ${MEMBER_PATH}`, `POST ${MEMBER_PATH}/tags`])
      expect(callAt(0).body).not.toHaveProperty('tags')
      expect(callAt(1).body).toEqual({
        tags: [
          { name: 'beta', status: 'active' },
          { name: 'signup-2026', status: 'active' },
        ],
      })
      expect(contact.tags).toEqual(['signup-2026', 'beta'])
    })

    it('writes to the audience named by listId instead of MAILCHIMP_LIST_ID', async () => {
      respondWith(jsonResponse(200, member({ list_id: OTHER_LIST })))

      await fresh().upsertContact({ email: ADA }, OTHER_LIST)

      expect(callLines()).toEqual([`PUT ${OTHER_MEMBER_PATH}`])
    })

    it.each([
      ['a non-object contact', null, /contact must be an object/],
      ['a missing email', { firstName: 'Ada' }, /email must be an email address/],
      ['an email without @', { email: 'ada.example.com' }, /email must be an email address/],
      ['an email with spaces inside', { email: 'ada @example.com' }, /email must be/],
      ['an unknown status', { email: ADA, status: 'archived' }, /contact\.status must be one of/],
      [
        'tags that are not an array',
        { email: ADA, tags: 'beta' },
        /contact\.tags must be an array/,
      ],
      ['a blank tag', { email: ADA, tags: ['beta', ' '] }, /contact\.tags must be an array/],
      ['array properties', { email: ADA, properties: ['PLAN'] }, /contact\.properties must be/],
      [
        'a non-string firstName',
        { email: ADA, firstName: 42 },
        /contact\.firstName must be a string/,
      ],
    ])('throws a TypeError for %s without calling Mailchimp', async (_case, input, message) => {
      const error = await rejectionOf(() =>
        fresh().upsertContact(input as unknown as MarketingContact),
      )

      expect(error).toBeInstanceOf(TypeError)
      expect((error as Error).message).toMatch(message)
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it('throws a TypeError for a blank listId', async () => {
      await expect(fresh().upsertContact({ email: ADA }, ' ')).rejects.toThrow(
        /listId must be a Mailchimp Audience ID/,
      )
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it('throws the tagged config error naming MAILCHIMP_LIST_ID when no audience is configured', async () => {
      delete process.env.MAILCHIMP_LIST_ID

      const error = await rejectionOf(() => fresh().upsertContact({ email: ADA }))

      expect(error).toMatchObject({ statusCode: 503, errorKey: 'config.notConfigured' })
      expect((error as Error).message).toContain('MAILCHIMP_LIST_ID')
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it('names the missing API key before the missing audience', async () => {
      delete process.env.MAILCHIMP_API_KEY
      delete process.env.MAILCHIMP_LIST_ID

      await expect(fresh().upsertContact({ email: ADA })).rejects.toThrow(/^MAILCHIMP_API_KEY/)
    })

    it('reports a missing audience by name when the PUT answers 404', async () => {
      respondWith(notFound(), notFound())

      const error = await rejectionOf(() => fresh().upsertContact({ email: ADA }))

      expect(callLines()).toEqual([`PUT ${MEMBER_PATH}`, `GET ${LIST_PATH}`])
      expect(callAt(1).query).toEqual({ fields: 'id' })
      expect(error).toBeInstanceOf(MailchimpApiError)
      expect(error).toMatchObject({ status: 404, operation: 'upsertContact' })
      expect((error as Error).message).toContain(`Mailchimp audience "${LIST_ID}" does not exist`)
      expect((error as Error).message).toContain('MAILCHIMP_LIST_ID')
      expect(vi.mocked(trackBondFailure).mock.calls.at(-1)?.[0]).toMatchObject({
        error: { name: 'MailchimpListNotFound' },
      })
    })

    it('rethrows a 404 of an existing audience as the API error', async () => {
      respondWith(notFound(), listFound())

      await expect(fresh().upsertContact({ email: ADA })).rejects.toMatchObject({
        name: 'MailchimpApiError',
        status: 404,
        title: 'Resource Not Found',
      })
    })

    it('throws Mailchimp rejections without writing tags', async () => {
      respondWith(problem(400, 'Invalid Resource', 'Please provide a valid email address.'))

      await expect(fresh().upsertContact({ email: ADA, tags: ['beta'] })).rejects.toMatchObject({
        status: 400,
        title: 'Invalid Resource',
      })
      expect(mockFetch).toHaveBeenCalledTimes(1)
    })

    it('rejects a 2xx body that is not a member', async () => {
      respondWith(jsonResponse(200, { unexpected: true }))

      await expect(fresh().upsertContact({ email: ADA })).rejects.toThrow(
        'Mailchimp upsertContact returned a body that is not a Mailchimp audience member',
      )
      expect(vi.mocked(trackBondFailure).mock.calls[0]?.[0]).toMatchObject({
        error: { name: 'MailchimpInvalidResponse' },
      })
    })
  })

  describe('getContact', () => {
    it('reads the member without _links and maps it', async () => {
      respondWith(jsonResponse(200, member()))

      await expect(fresh().getContact(ADA)).resolves.toEqual(ADA_CONTACT)
      expect(callLines()).toEqual([`GET ${MEMBER_PATH}`])
      expect(callAt(0).query).toEqual({ exclude_fields: '_links' })
    })

    it('resolves null for a missing member after confirming the audience exists, once', async () => {
      respondWith(notFound(), listFound(), notFound())

      const mailchimp = fresh()
      await expect(mailchimp.getContact(ADA)).resolves.toBeNull()
      await expect(mailchimp.getContact('grace@example.com')).resolves.toBeNull()

      expect(callLines()).toEqual([
        `GET ${MEMBER_PATH}`,
        `GET ${LIST_PATH}`,
        `GET /3.0/lists/${LIST_ID}/members/9f528ceb410182ebd9d490172948f11f`,
      ])
    })

    it('throws instead of resolving null when the audience itself does not exist', async () => {
      respondWith(notFound(), notFound())

      await expect(fresh().getContact(ADA)).rejects.toThrow(
        `Mailchimp audience "${LIST_ID}" does not exist (getContact)`,
      )
    })

    it('treats a member read as proof the audience exists', async () => {
      respondWith(jsonResponse(200, member()), notFound())

      const mailchimp = fresh()
      await mailchimp.getContact(ADA)
      await expect(mailchimp.unsubscribeContact('grace@example.com')).resolves.toBeUndefined()

      expect(callLines()).toEqual([
        `GET ${MEMBER_PATH}`,
        `PATCH /3.0/lists/${LIST_ID}/members/9f528ceb410182ebd9d490172948f11f`,
      ])
    })

    it('resolves null for an archived member', async () => {
      respondWith(jsonResponse(200, member({ status: 'archived' })))

      await expect(fresh().getContact(ADA)).resolves.toBeNull()
    })

    it.each([
      ['transactional', 'unsubscribed'],
      ['cleaned', 'cleaned'],
      ['pending', 'pending'],
      ['unsubscribed', 'unsubscribed'],
    ])('maps Mailchimp status %s to %s', async (mailchimpStatus, status) => {
      respondWith(jsonResponse(200, member({ status: mailchimpStatus })))

      await expect(fresh().getContact(ADA)).resolves.toMatchObject({ status })
    })

    it('leaves out an unknown status and empty names', async () => {
      respondWith(
        jsonResponse(
          200,
          member({
            status: 'something-new',
            merge_fields: { FNAME: '', LNAME: '' },
            tags: [],
            tags_count: 0,
          }),
        ),
      )

      await expect(fresh().getContact(ADA)).resolves.toEqual({
        id: ADA_HASH,
        email: ADA,
        tags: [],
        properties: {},
      })
    })

    it('pages through the tags endpoint when the member has more tags than the read embeds', async () => {
      respondWith(
        jsonResponse(200, member({ tags_count: 1002, tags: tagPage(0, 50) })),
        jsonResponse(200, { tags: tagPage(0, 1000), total_items: 1002 }),
        jsonResponse(200, { tags: tagPage(1000, 2), total_items: 1002 }),
      )

      const contact = await fresh().getContact(ADA)

      expect(callLines()).toEqual([
        `GET ${MEMBER_PATH}`,
        `GET ${MEMBER_PATH}/tags`,
        `GET ${MEMBER_PATH}/tags`,
      ])
      expect(callAt(1).query).toEqual({ count: '1000', offset: '0' })
      expect(callAt(2).query).toEqual({ count: '1000', offset: '1000' })
      expect(contact?.tags).toHaveLength(1002)
      expect(contact?.tags?.at(-1)).toBe('tag-1001')
    })

    it('rejects a tag page that is not one', async () => {
      respondWith(
        jsonResponse(200, member({ tags_count: 60, tags: tagPage(0, 50) })),
        jsonResponse(200, { nope: true }),
      )

      await expect(fresh().getContact(ADA)).rejects.toThrow(
        'Mailchimp getContact returned a body that is not a page of member tags',
      )
    })

    it('throws Mailchimp failures', async () => {
      respondWith(problem(401, 'API Key Invalid', 'Your API key may be invalid.'))

      await expect(fresh().getContact(ADA)).rejects.toMatchObject({ status: 401 })
    })
  })

  describe('unsubscribeContact', () => {
    it("PATCHes the member's status to unsubscribed", async () => {
      respondWith(jsonResponse(200, member({ status: 'unsubscribed' })))

      await expect(fresh().unsubscribeContact(ADA)).resolves.toBeUndefined()

      expect(callLines()).toEqual([`PATCH ${MEMBER_PATH}`])
      expect(callAt(0).body).toEqual({ status: 'unsubscribed' })
    })

    it('resolves without creating a member when none has that email', async () => {
      respondWith(notFound(), listFound())

      await expect(fresh().unsubscribeContact(ADA, OTHER_LIST)).resolves.toBeUndefined()

      expect(callLines()).toEqual([`PATCH ${OTHER_MEMBER_PATH}`, `GET /3.0/lists/${OTHER_LIST}`])
    })

    it('never silently skips an unsubscribe because of a wrong audience id', async () => {
      respondWith(notFound(), notFound())

      await expect(fresh().unsubscribeContact(ADA)).rejects.toThrow(/does not exist/)
    })
  })

  describe('deleteContact', () => {
    it('archives the member by default', async () => {
      respondWith(jsonResponse(204))

      await expect(fresh().deleteContact(ADA)).resolves.toBeUndefined()

      expect(callLines()).toEqual([`DELETE ${MEMBER_PATH}`])
    })

    it("erases the member with deleteMode 'permanent'", async () => {
      respondWith(jsonResponse(204))

      await createProvider({ deleteMode: 'permanent' }).deleteContact(ADA)

      expect(callLines()).toEqual([`POST ${MEMBER_PATH}/actions/delete-permanent`])
      expect(callAt(0).init.body).toBeUndefined()
    })

    it('resolves when no member has that email', async () => {
      respondWith(notFound(), listFound())

      await expect(fresh().deleteContact(ADA)).resolves.toBeUndefined()
    })

    it('throws when the audience does not exist', async () => {
      respondWith(notFound(), notFound())

      await expect(createProvider({ deleteMode: 'permanent' }).deleteContact(ADA)).rejects.toThrow(
        /does not exist \(deleteContact\)/,
      )
    })
  })

  describe('addTags / removeTags', () => {
    it('marks the tags active, once each', async () => {
      respondWith(jsonResponse(204))

      await fresh().addTags(ADA, ['customer', 'vip', 'customer'])

      expect(callLines()).toEqual([`POST ${MEMBER_PATH}/tags`])
      expect(callAt(0).body).toEqual({
        tags: [
          { name: 'customer', status: 'active' },
          { name: 'vip', status: 'active' },
        ],
      })
    })

    it('marks the tags inactive to remove them', async () => {
      respondWith(jsonResponse(204))

      await fresh().removeTags(ADA, ['vip'], OTHER_LIST)

      expect(callLines()).toEqual([`POST ${OTHER_MEMBER_PATH}/tags`])
      expect(callAt(0).body).toEqual({ tags: [{ name: 'vip', status: 'inactive' }] })
    })

    it('makes no request for an empty tag list, but still validates the email', async () => {
      await expect(fresh().addTags(ADA, [])).resolves.toBeUndefined()
      await expect(fresh().removeTags(ADA, [])).resolves.toBeUndefined()
      await expect(fresh().addTags('nope', [])).rejects.toBeInstanceOf(TypeError)

      expect(mockFetch).not.toHaveBeenCalled()
    })

    it('addTags rejects with MarketingContactNotFoundError for an unknown email', async () => {
      respondWith(notFound(), listFound())

      const error = await rejectionOf(() => fresh().addTags(ADA, ['vip']))

      expect(error).toBeInstanceOf(MarketingContactNotFoundError)
      expect(error).toMatchObject({ operation: 'addTags', listId: LIST_ID })
      expect((error as Error).message).not.toContain(ADA)
      expect(trackBondFailure).not.toHaveBeenCalled()
    })

    it('removeTags resolves for an unknown email', async () => {
      respondWith(notFound(), listFound())

      await expect(fresh().removeTags(ADA, ['vip'])).resolves.toBeUndefined()
    })

    it('throws a TypeError for tags that are not an array of non-blank strings', async () => {
      await expect(fresh().addTags(ADA, 'vip' as unknown as readonly string[])).rejects.toThrow(
        /tags must be an array of tag names/,
      )
      await expect(fresh().removeTags(ADA, [''])).rejects.toThrow(/tags must be an array/)
      expect(mockFetch).not.toHaveBeenCalled()
    })
  })

  describe('sendEvent', () => {
    it('posts a member event with the properties as text and without the idempotency key', async () => {
      respondWith(jsonResponse(204))

      await fresh().sendEvent?.({
        email: ADA,
        eventName: 'trial_started',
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

      expect(callLines()).toEqual([`POST ${MEMBER_PATH}/events`])
      expect(callAt(0).body).toEqual({
        name: 'trial_started',
        properties: {
          plan: 'pro',
          seats: '3',
          annual: 'false',
          startedAt: '2026-12-17T10:00:00.000Z',
        },
      })
      expect(callAt(0).headers.has('idempotency-key')).toBe(false)
    })

    it('sends only the name when there are no properties', async () => {
      respondWith(jsonResponse(204))

      await fresh().sendEvent?.({ email: ADA, eventName: 'logged_in' })

      expect(callAt(0).body).toEqual({ name: 'logged_in' })
    })

    it.each([
      ['a 1-character name', { email: ADA, eventName: 'x' }, /2–30 characters/],
      ['a 31-character name', { email: ADA, eventName: 'x'.repeat(31) }, /2–30 characters/],
      ['an object property', { email: ADA, eventName: 'paid', properties: { a: {} } }, /a must be/],
      [
        'a NaN property',
        { email: ADA, eventName: 'paid', properties: { n: Number.NaN } },
        /n must be/,
      ],
      [
        'an invalid Date',
        { email: ADA, eventName: 'paid', properties: { d: new Date('x') } },
        /d must/,
      ],
      [
        'an empty idempotency key',
        { email: ADA, eventName: 'paid', idempotencyKey: '' },
        /idempotencyKey/,
      ],
      ['a bad email', { email: 'nope', eventName: 'paid' }, /email must be/],
    ])('throws a TypeError for %s without calling Mailchimp', async (_case, event, message) => {
      const error = await rejectionOf(async () => fresh().sendEvent?.(event))

      expect(error).toBeInstanceOf(TypeError)
      expect((error as Error).message).toMatch(message)
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it('rejects with MarketingContactNotFoundError for an unknown email', async () => {
      respondWith(notFound(), listFound())

      await expect(
        fresh().sendEvent?.({ email: ADA, eventName: 'trial_started' }),
      ).rejects.toBeInstanceOf(MarketingContactNotFoundError)
    })
  })
})
