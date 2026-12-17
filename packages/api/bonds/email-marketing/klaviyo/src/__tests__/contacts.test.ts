/**
 * Tests for the Klaviyo profile, consent and event operations, through the provider.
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
  type MarketingEvent,
} from '@molecule/api-email-marketing'

import { createProvider, KlaviyoApiError } from '../index.js'
import {
  accepted,
  ADA,
  ADA_ID,
  callAt,
  callLines,
  consent,
  consentJobBody,
  DELETE,
  EVENT,
  FIND,
  found,
  IMPORT,
  jsonResponse,
  klaviyoError,
  LIST,
  mockFetch,
  nobody,
  OTHER_LIST,
  PATCH,
  profile,
  READ,
  rejectionOf,
  respondWith,
  single,
  SUBSCRIBE,
  SUBSCRIBED_CONSENT,
  UNSUBSCRIBE,
  useKlaviyoTestEnv,
} from './helpers.js'

/** The contact `profile({ subscriptions: SUBSCRIBED_CONSENT })` maps to. */
const ADA_CONTACT: MarketingContact = {
  id: ADA_ID,
  email: ADA,
  firstName: 'Ada',
  lastName: 'Lovelace',
  status: 'subscribed',
  tags: ['signup-2026'],
  properties: { plan: 'pro', external_id: 'user_42' },
}

/** The filter `getContact()` sends for the test contact. */
const ADA_FILTER = 'equals(email,"ada@example.com")'

/**
 * The PATCH body of a `patch_properties` update of the test profile.
 * @param patch - The append / unappend / unset operations.
 * @returns The JSON:API body.
 */
const patchBody = (patch: Record<string, unknown>): Record<string, unknown> => ({
  data: { type: 'profile', id: ADA_ID, attributes: {}, meta: { patch_properties: patch } },
})

describe('Klaviyo email-marketing operations', () => {
  useKlaviyoTestEnv()

  /**
   * A provider with default options.
   * @returns The provider.
   */
  const klaviyo = (): EmailMarketingProvider => createProvider()

  describe('upsertContact', () => {
    it('imports a new profile, subscribes it (no list configured) and maps the result', async () => {
      respondWith(single(201, profile()), accepted())

      const contact = await klaviyo().upsertContact({
        email: ' Ada@Example.COM ',
        firstName: 'Ada',
      })

      expect(callLines()).toEqual([IMPORT, SUBSCRIBE])
      expect(callAt(0).body).toEqual({
        data: { type: 'profile', attributes: { email: ADA, first_name: 'Ada' } },
      })
      expect(callAt(1).body).toEqual(consentJobBody('create', ADA))
      expect(contact).toEqual(ADA_CONTACT)
    })

    it('adds a new subscriber to KLAVIYO_LIST_ID, or to the listId the call names', async () => {
      process.env.KLAVIYO_LIST_ID = ` ${LIST} `
      respondWith(single(201, profile()), accepted(), single(201, profile()), accepted())

      await klaviyo().upsertContact({ email: ADA })
      await klaviyo().upsertContact({ email: ADA }, ` ${OTHER_LIST} `)

      expect(callAt(1).body).toEqual(consentJobBody('create', ADA, LIST))
      expect(callAt(3).body).toEqual(consentJobBody('create', ADA, OTHER_LIST))
    })

    it('keeps the consent of an existing subscribed profile (reads it, sends no job)', async () => {
      respondWith(
        single(200, profile()),
        single(200, profile({ subscriptions: SUBSCRIBED_CONSENT })),
      )

      const contact = await klaviyo().upsertContact({ email: ADA })

      expect(callLines()).toEqual([IMPORT, READ])
      expect(callAt(1).query).toEqual({ 'additional-fields[profile]': 'subscriptions' })
      expect(contact).toEqual(ADA_CONTACT)
    })

    it('never re-subscribes an existing profile that unsubscribed', async () => {
      respondWith(
        single(200, profile()),
        single(200, profile({ subscriptions: consent({ consent: 'UNSUBSCRIBED' }) })),
      )

      const contact = await klaviyo().upsertContact({ email: ADA })

      expect(callLines()).toEqual([IMPORT, READ])
      expect(contact.status).toBe('unsubscribed')
    })

    it('subscribes an existing profile that never had email consent (created by an event or form)', async () => {
      process.env.KLAVIYO_LIST_ID = LIST
      respondWith(
        single(200, profile()),
        single(200, profile({ subscriptions: consent({ consent: 'NEVER_SUBSCRIBED' }) })),
        accepted(),
      )

      const contact = await klaviyo().upsertContact({ email: ADA })

      expect(callLines()).toEqual([IMPORT, READ, SUBSCRIBE])
      expect(callAt(2).body).toEqual(consentJobBody('create', ADA, LIST))
      expect(contact.status).toBe('subscribed')
    })

    it('keeps the consent when the read returns none', async () => {
      respondWith(single(200, profile()), single(200, profile()))

      const contact = await klaviyo().upsertContact({ email: ADA })

      expect(callLines()).toEqual([IMPORT, READ])
      expect(contact.status).toBeUndefined()
    })

    it("writes status 'subscribed' as asked, without reading the consent first", async () => {
      respondWith(single(200, profile()), accepted())

      const contact = await klaviyo().upsertContact({ email: ADA, status: 'subscribed' })

      expect(callLines()).toEqual([IMPORT, SUBSCRIBE])
      expect(contact.status).toBe('subscribed')
    })

    it("writes status 'unsubscribed' account-wide, naming only a list the call passes", async () => {
      process.env.KLAVIYO_LIST_ID = LIST
      respondWith(single(201, profile()), accepted(), single(200, profile()), accepted())

      const first = await klaviyo().upsertContact({ email: ADA, status: 'unsubscribed' })
      await klaviyo().upsertContact({ email: ADA, status: 'unsubscribed' }, OTHER_LIST)

      expect(callLines()).toEqual([IMPORT, UNSUBSCRIBE, IMPORT, UNSUBSCRIBE])
      expect(callAt(1).body).toEqual(consentJobBody('delete', ADA))
      expect(callAt(3).body).toEqual(consentJobBody('delete', ADA, OTHER_LIST))
      expect(first.status).toBe('unsubscribed')
    })

    it('appends only the tags the profile does not have yet', async () => {
      respondWith(single(200, profile()), jsonResponse(200, { data: profile() }), accepted())

      const contact = await klaviyo().upsertContact({
        email: ADA,
        status: 'subscribed',
        tags: ['signup-2026', 'vip', 'vip'],
      })

      expect(callLines()).toEqual([IMPORT, PATCH, SUBSCRIBE])
      expect(callAt(0).body).toEqual({ data: { type: 'profile', attributes: { email: ADA } } })
      expect(callAt(1).body).toEqual(patchBody({ append: { tags: ['vip'] } }))
      expect(contact.tags).toEqual(['signup-2026', 'vip'])
    })

    it('sends no PATCH when every tag is already there', async () => {
      respondWith(single(200, profile()), accepted())

      await klaviyo().upsertContact({ email: ADA, status: 'subscribed', tags: ['signup-2026'] })

      expect(callLines()).toEqual([IMPORT, SUBSCRIBE])
    })

    it('writes tags to the tagsProperty the provider was created with', async () => {
      respondWith(
        single(200, profile({ properties: { segments: ['beta'], tags: ['not-mine'] } })),
        jsonResponse(200, { data: profile() }),
        accepted(),
      )

      const contact = await createProvider({ tagsProperty: 'segments' }).upsertContact({
        email: ADA,
        status: 'subscribed',
        tags: ['beta', 'vip'],
      })

      expect(callAt(1).body).toEqual(patchBody({ append: { segments: ['vip'] } }))
      expect(contact.tags).toEqual(['beta', 'vip'])
      expect(contact.properties).toEqual({ tags: ['not-mine'], external_id: 'user_42' })
    })

    it('writes standard attributes as such, other keys as custom properties, and unsets null ones', async () => {
      respondWith(
        single(
          200,
          profile({
            external_id: 'user_7',
            properties: { plan: 'team', legacy: 'old', tags: [] },
          }),
        ),
        jsonResponse(200, { data: profile() }),
        accepted(),
      )

      const contact = await klaviyo().upsertContact({
        email: ADA,
        lastName: 'King',
        status: 'subscribed',
        properties: {
          external_id: 'user_7',
          organization: null,
          location: { city: 'London', country: 'United Kingdom' },
          plan: 'team',
          signedUpAt: new Date('2026-02-03T04:05:06Z'),
          prefs: { weekly: true, topics: ['ai'], skipped: undefined },
          legacy: null,
          ignored: undefined,
        },
      })

      expect(callAt(0).body).toEqual({
        data: {
          type: 'profile',
          attributes: {
            email: ADA,
            last_name: 'King',
            external_id: 'user_7',
            organization: null,
            location: { city: 'London', country: 'United Kingdom' },
            properties: {
              plan: 'team',
              signedUpAt: '2026-02-03T04:05:06.000Z',
              prefs: { weekly: true, topics: ['ai'] },
            },
          },
        },
      })
      expect(callAt(1).body).toEqual(patchBody({ unset: ['legacy'] }))
      expect(contact.properties).toEqual({ plan: 'team', external_id: 'user_7' })
    })

    it('keeps a property named __proto__ as caller data', async () => {
      respondWith(single(200, profile()), accepted())

      await klaviyo().upsertContact({
        email: ADA,
        status: 'subscribed',
        properties: JSON.parse('{"__proto__": "x"}') as Record<string, unknown>,
      })

      const attributes = (callAt(0).body as { data: { attributes: Record<string, unknown> } }).data
        .attributes
      expect(Object.keys(attributes.properties as object)).toEqual(['__proto__'])
    })

    it.each([
      ['a non-object contact', 'not-a-contact', 'contact must be an object'],
      ['a missing email', {}, 'email must be an email address'],
      ['an email without @', { email: 'ada.example.com' }, 'email must be an email address'],
      [
        'an email with a control character',
        { email: `ada${String.fromCharCode(1)}@example.com` },
        'email must be an email address',
      ],
      [
        "status 'pending'",
        { email: ADA, status: 'pending' },
        "Klaviyo cannot set status 'pending'",
      ],
      [
        "status 'cleaned'",
        { email: ADA, status: 'cleaned' },
        "Klaviyo cannot set status 'cleaned'",
      ],
      ['an unknown status', { email: ADA, status: 'gone' }, "'subscribed' or 'unsubscribed'"],
      ['tags that are not an array', { email: ADA, tags: 'vip' }, 'contact.tags must be an array'],
      ['a blank tag', { email: ADA, tags: ['vip', ' '] }, 'contact.tags must be an array'],
      [
        'a non-string firstName',
        { email: ADA, firstName: 42 },
        'contact.firstName must be a string',
      ],
      [
        'properties that are not an object',
        { email: ADA, properties: ['x'] },
        'contact.properties must be an object',
      ],
      [
        'a reserved property',
        { email: ADA, properties: { first_name: 'A' } },
        'contact.properties.first_name is a field',
      ],
      [
        'the tags property',
        { email: ADA, properties: { tags: ['x'] } },
        'contact.properties.tags holds the tags',
      ],
      ['a bigint value', { email: ADA, properties: { n: 1n } }, 'contact.properties.n must be'],
      [
        'a NaN value',
        { email: ADA, properties: { n: Number.NaN } },
        'contact.properties.n must be',
      ],
      [
        'an invalid Date',
        { email: ADA, properties: { d: new Date('nope') } },
        'contact.properties.d must be',
      ],
      ['a Map value', { email: ADA, properties: { m: new Map() } }, 'contact.properties.m must be'],
      [
        'a nested function',
        { email: ADA, properties: { o: { f: () => 1 } } },
        'contact.properties.o.f must be',
      ],
      [
        'a non-object location',
        { email: ADA, properties: { location: 'London' } },
        'contact.properties.location must be an object',
      ],
      [
        'a non-string standard attribute',
        { email: ADA, properties: { external_id: 42 } },
        'contact.properties.external_id must be a string',
      ],
    ])('throws a TypeError for %s without calling Klaviyo', async (_case, input, message) => {
      const error = await rejectionOf(() =>
        klaviyo().upsertContact(input as unknown as MarketingContact),
      )

      expect(error).toBeInstanceOf(TypeError)
      expect((error as Error).message).toContain(message)
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it('throws a TypeError for a value nested too deep', async () => {
      let deep: unknown = 'leaf'
      for (let level = 0; level < 12; level += 1) deep = { deep }

      await expect(klaviyo().upsertContact({ email: ADA, properties: { deep } })).rejects.toThrow(
        'nests deeper than 10 levels',
      )
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it('throws a TypeError for a blank listId without calling Klaviyo', async () => {
      await expect(klaviyo().upsertContact({ email: ADA }, ' ')).rejects.toThrow(
        'listId must be a Klaviyo list ID',
      )
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it('rejects with KlaviyoApiError when Klaviyo refuses the import, and stops there', async () => {
      respondWith(
        klaviyoError(
          409,
          'duplicate_profile',
          'Conflict.',
          'A profile already exists with one of these identifiers.',
        ),
      )

      const error = await rejectionOf(() =>
        klaviyo().upsertContact({ email: ADA, properties: { external_id: 'user_1' } }),
      )

      expect(error).toBeInstanceOf(KlaviyoApiError)
      expect(error).toMatchObject({
        status: 409,
        code: 'duplicate_profile',
        operation: 'upsertContact',
      })
      expect(callLines()).toEqual([IMPORT])
    })

    it('rejects with KlaviyoApiError when the import answer is not a profile', async () => {
      respondWith(jsonResponse(200, { data: { type: 'profile' } }))

      const error = await rejectionOf(() => klaviyo().upsertContact({ email: ADA }))

      expect(error).toBeInstanceOf(KlaviyoApiError)
      expect((error as Error).message).toBe(
        'Klaviyo upsertContact returned a body that is not a Klaviyo profile',
      )
      expect(vi.mocked(trackBondFailure).mock.calls[0]?.[0]).toMatchObject({
        error: { name: 'KlaviyoInvalidResponse' },
      })
    })

    it('throws the tagged config error before anything else when the key is missing', async () => {
      delete process.env.KLAVIYO_API_KEY

      await expect(klaviyo().upsertContact({ email: ADA })).rejects.toMatchObject({
        statusCode: 503,
        errorKey: 'config.notConfigured',
      })
      expect(mockFetch).not.toHaveBeenCalled()
    })
  })

  describe('getContact', () => {
    it('looks the profile up by an escaped email filter, with its consent, and maps it', async () => {
      respondWith(found(profile({ subscriptions: SUBSCRIBED_CONSENT })))

      const contact = await klaviyo().getContact(' Ada@Example.com ')

      expect(callLines()).toEqual([FIND])
      expect(callAt(0).query).toEqual({
        filter: ADA_FILTER,
        'additional-fields[profile]': 'subscriptions',
      })
      expect(contact).toEqual(ADA_CONTACT)
    })

    it('resolves null when no profile has that email', async () => {
      respondWith(nobody())

      await expect(klaviyo().getContact(ADA)).resolves.toBeNull()
    })

    it('keeps an email that tries to break out of the filter inside one string literal', async () => {
      respondWith(found(profile({ subscriptions: SUBSCRIBED_CONSENT })))

      const contact = await klaviyo().getContact('x"),equals(id,"1@example.com')

      expect(callAt(0).query.filter).toBe('equals(email,"x\\"),equals(id,\\"1@example.com")')
      // The server ignored the filter and returned someone else: never used.
      expect(contact).toBeNull()
    })

    it('never returns a profile whose email does not match (a filter the server ignored)', async () => {
      respondWith(
        found(
          profile({ email: 'grace@example.com' }, '01OTHERPROFILEID00000000000'),
          profile({ email: 'ADA@example.com', subscriptions: SUBSCRIBED_CONSENT }),
        ),
      )

      const contact = await klaviyo().getContact(ADA)

      expect(contact?.id).toBe(ADA_ID)
      expect(contact?.email).toBe('ADA@example.com')
    })

    it.each([
      ['SUBSCRIBED', {}, 'subscribed'],
      [
        'UNSUBSCRIBED',
        { consent: 'UNSUBSCRIBED', can_receive_email_marketing: false },
        'unsubscribed',
      ],
      [
        'NEVER_SUBSCRIBED',
        { consent: 'NEVER_SUBSCRIBED', can_receive_email_marketing: false },
        'unsubscribed',
      ],
      [
        'a hard bounce',
        { suppression: [{ reason: 'HARD_BOUNCE', timestamp: '2026-01-01' }] },
        'cleaned',
      ],
      [
        'an invalid address',
        { suppression: [{ reason: 'INVALID_EMAIL', timestamp: '2026-01-01' }] },
        'cleaned',
      ],
      [
        'a user suppression',
        { suppression: [{ reason: 'USER_SUPPRESSED', timestamp: '2026-01-01' }] },
        'unsubscribed',
      ],
      [
        'a spam complaint',
        { suppression: [{ reason: 'SPAM_COMPLAINT', timestamp: '2026-01-01' }] },
        'unsubscribed',
      ],
      ['consent Klaviyo will not send to', { can_receive_email_marketing: false }, 'unsubscribed'],
    ])('reads %s as %s', async (_case, marketing, status) => {
      respondWith(found(profile({ subscriptions: consent(marketing) })))

      const contact = await klaviyo().getContact(ADA)

      expect(contact?.status).toBe(status)
    })

    it('counts a list-specific unsubscribe only for the list asked about', async () => {
      const subscriptions = consent({
        list_suppressions: [{ list_id: LIST, reason: 'USER_SUPPRESSED', timestamp: '2026-01-01' }],
      })
      respondWith(
        found(profile({ subscriptions })),
        found(profile({ subscriptions })),
        found(profile({ subscriptions })),
      )

      expect((await klaviyo().getContact(ADA, LIST))?.status).toBe('unsubscribed')
      expect((await klaviyo().getContact(ADA, OTHER_LIST))?.status).toBe('subscribed')
      expect((await klaviyo().getContact(ADA))?.status).toBe('subscribed')
    })

    it('leaves status out when Klaviyo returned no consent', async () => {
      respondWith(found(profile()))

      const contact = await klaviyo().getContact(ADA)

      expect(contact).not.toHaveProperty('status')
    })

    it('fills properties with custom properties and every standard attribute that is set', async () => {
      respondWith(
        found(
          profile({
            first_name: null,
            last_name: '',
            phone_number: '+15005550006',
            location: { city: 'London', country: null },
            properties: { plan: 'pro', tags: 'solo' },
          }),
        ),
      )

      const contact = await klaviyo().getContact(ADA)

      expect(contact).toEqual({
        id: ADA_ID,
        email: ADA,
        tags: ['solo'],
        properties: {
          plan: 'pro',
          phone_number: '+15005550006',
          external_id: 'user_42',
          location: { city: 'London', country: null },
        },
      })
    })

    it.each([
      ['a list with duplicates and non-strings', ['a', 'b', 'a', 7, ''], ['a', 'b']],
      ['a number', 7, []],
      ['an empty string', '', []],
    ])('reads a tags property holding %s', async (_case, value, tags) => {
      respondWith(found(profile({ properties: { tags: value } })))

      expect((await klaviyo().getContact(ADA))?.tags).toEqual(tags)
    })

    it.each([
      ['no data list', { data: 'x' }],
      ['a record without an id', { data: [{ type: 'profile', attributes: { email: ADA } }] }],
      ['a record without attributes', { data: [{ type: 'profile', id: ADA_ID }] }],
    ])('rejects with KlaviyoApiError for %s', async (_case, body) => {
      respondWith(jsonResponse(200, body))

      const error = await rejectionOf(() => klaviyo().getContact(ADA))

      expect(error).toBeInstanceOf(KlaviyoApiError)
      expect((error as Error).message).toBe(
        'Klaviyo getContact returned a body that is not a list of profiles',
      )
    })
  })

  describe('unsubscribeContact', () => {
    it('looks the profile up, then unsubscribes it account-wide', async () => {
      process.env.KLAVIYO_LIST_ID = LIST
      respondWith(found(profile()), accepted())

      await klaviyo().unsubscribeContact(' ADA@example.com')

      expect(callLines()).toEqual([FIND, UNSUBSCRIBE])
      expect(callAt(0).query).toEqual({ filter: ADA_FILTER })
      expect(callAt(1).body).toEqual(consentJobBody('delete', ADA))
    })

    it('names the list the call passes', async () => {
      respondWith(found(profile()), accepted())

      await klaviyo().unsubscribeContact(ADA, OTHER_LIST)

      expect(callAt(1).body).toEqual(consentJobBody('delete', ADA, OTHER_LIST))
    })

    it('resolves without creating a profile when none has that email', async () => {
      respondWith(nobody())

      await expect(klaviyo().unsubscribeContact(ADA)).resolves.toBeUndefined()
      expect(callLines()).toEqual([FIND])
    })

    it('rejects with KlaviyoApiError when the job is refused', async () => {
      respondWith(
        found(profile()),
        klaviyoError(403, 'permission_denied', 'Forbidden.', 'Missing scope.'),
      )

      await expect(klaviyo().unsubscribeContact(ADA)).rejects.toMatchObject({
        name: 'KlaviyoApiError',
        status: 403,
        operation: 'unsubscribeContact',
      })
    })

    it('throws a TypeError for an invalid listId without calling Klaviyo', async () => {
      await expect(klaviyo().unsubscribeContact(ADA, 7 as unknown as string)).rejects.toThrow(
        TypeError,
      )
      expect(mockFetch).not.toHaveBeenCalled()
    })
  })

  describe('deleteContact', () => {
    it('looks the profile up, then requests its data-privacy deletion by email', async () => {
      respondWith(found(profile()), accepted())

      await klaviyo().deleteContact('Ada@Example.com')

      expect(callLines()).toEqual([FIND, DELETE])
      expect(callAt(1).body).toEqual({
        data: {
          type: 'data-privacy-deletion-job',
          attributes: { profile: { data: { type: 'profile', attributes: { email: ADA } } } },
        },
      })
    })

    it('resolves when no profile has that email', async () => {
      respondWith(nobody())

      await expect(klaviyo().deleteContact(ADA)).resolves.toBeUndefined()
      expect(callLines()).toEqual([FIND])
    })

    it('resolves when the profile was erased since the lookup (404)', async () => {
      respondWith(
        found(profile()),
        klaviyoError(404, 'not_found', 'Not found.', 'Profile not found.'),
      )

      await expect(klaviyo().deleteContact(ADA)).resolves.toBeUndefined()
      expect(trackBondFailure).not.toHaveBeenCalled()
    })

    it('throws a TypeError for a listId without calling Klaviyo', async () => {
      await expect(klaviyo().deleteContact(ADA, LIST)).rejects.toThrow(
        'deleteContact() erases the profile everywhere and takes no listId',
      )
      expect(mockFetch).not.toHaveBeenCalled()
    })
  })

  describe('addTags', () => {
    it('appends only the missing tags to the tags property', async () => {
      respondWith(found(profile()), jsonResponse(200, { data: profile() }))

      await klaviyo().addTags(ADA, ['signup-2026', 'customer', 'customer'], LIST)

      expect(callLines()).toEqual([FIND, PATCH])
      expect(callAt(0).query).toEqual({ filter: ADA_FILTER })
      expect(callAt(1).body).toEqual(patchBody({ append: { tags: ['customer'] } }))
    })

    it('sends nothing when the profile already has every tag', async () => {
      respondWith(found(profile()))

      await klaviyo().addTags(ADA, ['signup-2026'])

      expect(callLines()).toEqual([FIND])
    })

    it('rejects with MarketingContactNotFoundError (no email in the message) when no profile has that email', async () => {
      respondWith(nobody())

      const error = await rejectionOf(() => klaviyo().addTags(ADA, ['customer']))

      expect(error).toBeInstanceOf(MarketingContactNotFoundError)
      expect(error).toMatchObject({ operation: 'addTags', listId: undefined })
      expect((error as Error).message).not.toContain(ADA)
      expect(callLines()).toEqual([FIND])
    })

    it('does nothing for an empty tag list', async () => {
      await klaviyo().addTags(ADA, [])

      expect(mockFetch).not.toHaveBeenCalled()
    })

    it.each([
      ['tags that are not an array', 'vip'],
      ['a non-string tag', ['vip', 3]],
    ])('throws a TypeError for %s without calling Klaviyo', async (_case, tags) => {
      await expect(klaviyo().addTags(ADA, tags as unknown as readonly string[])).rejects.toThrow(
        'tags must be an array of tag names',
      )
      expect(mockFetch).not.toHaveBeenCalled()
    })
  })

  describe('removeTags', () => {
    it('unappends only the tags the profile has', async () => {
      respondWith(
        found(profile({ properties: { tags: ['signup-2026', 'vip'] } })),
        jsonResponse(200, { data: profile() }),
      )

      await klaviyo().removeTags(ADA, ['vip', 'never-had'])

      expect(callLines()).toEqual([FIND, PATCH])
      expect(callAt(1).body).toEqual(patchBody({ unappend: { tags: ['vip'] } }))
    })

    it('sends nothing when the profile has none of the tags', async () => {
      respondWith(found(profile()))

      await klaviyo().removeTags(ADA, ['vip'])

      expect(callLines()).toEqual([FIND])
    })

    it('resolves when no profile has that email', async () => {
      respondWith(nobody())

      await expect(klaviyo().removeTags(ADA, ['vip'])).resolves.toBeUndefined()
      expect(callLines()).toEqual([FIND])
    })
  })

  describe('sendEvent', () => {
    it('looks the profile up, then posts the event with idempotencyKey as unique_id', async () => {
      respondWith(found(profile()), accepted())

      await klaviyo().sendEvent?.({
        email: ' Ada@Example.com',
        eventName: 'Trial Started',
        properties: {
          plan: 'pro',
          seats: 3,
          annual: false,
          startedAt: new Date('2026-03-04T05:06:07Z'),
          coupon: null,
          ref: undefined,
        },
        idempotencyKey: 'trial-started-user-42',
      })

      expect(callLines()).toEqual([FIND, EVENT])
      expect(callAt(1).body).toEqual({
        data: {
          type: 'event',
          attributes: {
            properties: {
              plan: 'pro',
              seats: 3,
              annual: false,
              startedAt: '2026-03-04T05:06:07.000Z',
            },
            metric: { data: { type: 'metric', attributes: { name: 'Trial Started' } } },
            profile: { data: { type: 'profile', attributes: { email: ADA } } },
            unique_id: 'trial-started-user-42',
          },
        },
      })
    })

    it('sends a fresh random unique_id per event without an idempotencyKey', async () => {
      respondWith(found(profile()), accepted(), found(profile()), accepted())

      await klaviyo().sendEvent?.({ email: ADA, eventName: 'Viewed Pricing' })
      await klaviyo().sendEvent?.({ email: ADA, eventName: 'Viewed Pricing' })

      /** The `attributes` of the event posted by fetch call `index`. */
      type EventAttributes = { unique_id: string; properties: object }
      const first = (callAt(1).body as { data: { attributes: EventAttributes } }).data.attributes
      const second = (callAt(3).body as { data: { attributes: EventAttributes } }).data.attributes
      expect(callLines()).toEqual([FIND, EVENT, FIND, EVENT])
      expect(first.unique_id).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
      )
      expect(second.unique_id).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
      )
      expect(first.unique_id).not.toBe(second.unique_id)
      expect(first.properties).toEqual({})
    })

    it('rejects with MarketingContactNotFoundError and posts nothing when no profile has that email', async () => {
      respondWith(nobody())

      const error = await rejectionOf(
        async () => await klaviyo().sendEvent?.({ email: ADA, eventName: 'Trial Started' }),
      )

      expect(error).toBeInstanceOf(MarketingContactNotFoundError)
      expect(error).toMatchObject({ operation: 'sendEvent' })
      expect(callLines()).toEqual([FIND])
    })

    it.each([
      ['a non-object event', 'event', 'event must be an object'],
      [
        'a blank eventName',
        { email: ADA, eventName: ' ' },
        'event.eventName must be a non-blank string',
      ],
      [
        'properties that are not an object',
        { email: ADA, eventName: 'X', properties: 'p' },
        'event.properties must be an object',
      ],
      [
        'an object property',
        { email: ADA, eventName: 'X', properties: { items: { a: 1 } } },
        'event.properties.items must be',
      ],
      [
        'a bigint property',
        { email: ADA, eventName: 'X', properties: { n: 1n } },
        'event.properties.n must be',
      ],
      [
        'a blank idempotencyKey',
        { email: ADA, eventName: 'X', idempotencyKey: '' },
        'event.idempotencyKey must be a non-blank string',
      ],
    ])('throws a TypeError for %s without calling Klaviyo', async (_case, event, message) => {
      const error = await rejectionOf(
        async () => await klaviyo().sendEvent?.(event as unknown as MarketingEvent),
      )

      expect(error).toBeInstanceOf(TypeError)
      expect((error as Error).message).toContain(message)
      expect(mockFetch).not.toHaveBeenCalled()
    })
  })
})
