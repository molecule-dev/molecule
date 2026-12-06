/**
 * Tests for the push subscription schemas.
 *
 * A subscription is read as the kind it is. Every field of the Web Push
 * schema is optional, so it used to read an FCM or an APN subscription as an
 * empty object, and a value of no kind as a Web Push one.
 */

import { describe, expect, it } from 'vitest'

import {
  apnPushSubscriptionSchema,
  fcmPushSubscriptionSchema,
  pushSubscriptionSchema,
  webPushSubscriptionSchema,
} from '../schema.js'

const WEB = { endpoint: 'https://push.example.com/x', keys: { p256dh: 'a', auth: 'b' } }
const FCM = { registrationId: 'r', registrationType: 'FCM' }
const APN = { registrationId: 'r' }

describe('push subscription schemas', () => {
  it('EXPLOIT BLOCKED: reads a subscription of each kind as itself', () => {
    expect(pushSubscriptionSchema.parse(WEB)).toEqual(WEB)
    expect(pushSubscriptionSchema.parse(FCM)).toEqual(FCM)
    expect(pushSubscriptionSchema.parse(APN)).toEqual(APN)
    expect(fcmPushSubscriptionSchema.parse(FCM)).toEqual(FCM)
    expect(apnPushSubscriptionSchema.parse(APN)).toEqual(APN)
    expect(webPushSubscriptionSchema.parse(WEB)).toEqual(WEB)
  })

  it('reads no subscription as none', () => {
    expect(pushSubscriptionSchema.parse(null)).toBeNull()
    expect(pushSubscriptionSchema.parse(undefined)).toBeUndefined()
  })

  it('keeps the fields of a Web Push subscription and no others', () => {
    // Browsers add fields of their own; they are not a subscription's keys.
    expect(pushSubscriptionSchema.parse({ ...WEB, expirationTime: 1234 })).toEqual(WEB)
    expect(pushSubscriptionSchema.parse({ keys: WEB.keys })).toEqual({ keys: WEB.keys })
    expect(pushSubscriptionSchema.parse({ endpoint: WEB.endpoint })).toEqual({
      endpoint: WEB.endpoint,
    })
  })

  it('reads an object no kind names as the empty Web Push subscription it allows', () => {
    // Every field of the Web Push schema is optional (see index.test.ts), and a schema
    // keeps the fields it knows and drops the rest.
    expect(pushSubscriptionSchema.parse({})).toEqual({})
    expect(pushSubscriptionSchema.parse({ registrationId: 7 })).toEqual({})
  })

  it('refuses a value that is no kind of subscription', () => {
    for (const value of [
      'anything',
      7,
      [],
      { endpoint: 7 },
      { keys: 'x' },
      { endpoint: 'https://push.example.com/x', keys: { p256dh: 'a' } },
      { keys: { p256dh: 'a', auth: 7 } },
    ]) {
      expect(pushSubscriptionSchema.safeParse(value).success, JSON.stringify(value)).toBe(false)
    }
  })
})
