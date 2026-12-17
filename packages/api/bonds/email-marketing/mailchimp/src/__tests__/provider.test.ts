/**
 * Tests for the Mailchimp provider factory and its use through the
 * `@molecule/api-email-marketing` core.
 *
 * @module
 */

import { describe, expect, it, vi } from 'vitest'

vi.mock('@molecule/api-analytics', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  trackBondFailure: vi.fn(),
}))

import * as core from '@molecule/api-email-marketing'

import { createProvider, provider } from '../index.js'
import {
  ADA,
  callAt,
  callLines,
  jsonResponse,
  LIST_PATH,
  listFound,
  member,
  MEMBER_PATH,
  notFound,
  respondWith,
  useMailchimpTestEnv,
} from './helpers.js'

describe('Mailchimp provider', () => {
  useMailchimpTestEnv()

  it("is named 'mailchimp' and implements the whole interface, events included", () => {
    expect(provider.name).toBe('mailchimp')
    for (const method of [
      'upsertContact',
      'getContact',
      'unsubscribeContact',
      'deleteContact',
      'addTags',
      'removeTags',
      'sendEvent',
    ] as const) {
      expect(typeof provider[method], method).toBe('function')
    }
  })

  it('reads no environment at creation', () => {
    delete process.env.MAILCHIMP_API_KEY
    delete process.env.MAILCHIMP_LIST_ID

    expect(() => createProvider()).not.toThrow()
  })

  it('throws a TypeError for an unknown deleteMode', () => {
    expect(() => createProvider({ deleteMode: 'forever' as unknown as 'archive' })).toThrow(
      "deleteMode must be 'archive' or 'permanent'",
    )
  })

  it('keeps the known audiences per provider instance', async () => {
    respondWith(notFound(), listFound(), notFound(), listFound())

    await createProvider().getContact(ADA)
    await createProvider().getContact(ADA)

    expect(callLines()).toEqual([
      `GET ${MEMBER_PATH}`,
      `GET ${LIST_PATH}`,
      `GET ${MEMBER_PATH}`,
      `GET ${LIST_PATH}`,
    ])
  })

  describe('bonded through @molecule/api-email-marketing', () => {
    it('serves the core convenience functions', async () => {
      core.setProvider(createProvider())
      respondWith(jsonResponse(200, member()), jsonResponse(204), jsonResponse(204))

      const contact = await core.upsertContact({ email: ADA, firstName: 'Ada' })
      await core.unsubscribeContact(ADA)
      await core.sendEvent({ email: ADA, eventName: 'trial_started' })

      expect(contact.email).toBe(ADA)
      expect(callLines()).toEqual([
        `PUT ${MEMBER_PATH}`,
        `PATCH ${MEMBER_PATH}`,
        `POST ${MEMBER_PATH}/events`,
      ])
      expect(callAt(2).body).toEqual({ name: 'trial_started' })
    })

    it("surfaces the core's not-found error class", async () => {
      core.setProvider(createProvider())
      respondWith(notFound(), listFound())

      await expect(core.addTags(ADA, ['vip'])).rejects.toBeInstanceOf(
        core.MarketingContactNotFoundError,
      )
    })
  })
})
