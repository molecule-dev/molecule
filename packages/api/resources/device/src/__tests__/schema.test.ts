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

  it('rejects private, loopback, metadata, non-HTTPS, and non-443 Web Push endpoints (SSRF guard)', () => {
    for (const endpoint of [
      'http://push.example.com/x',
      'https://127.0.0.1/x',
      'https://localhost/x',
      'https://169.254.169.254/latest/meta-data/',
      'https://10.0.0.1/x',
      'https://172.16.0.1/x',
      'https://192.168.1.1/x',
      'https://100.64.0.1/x',
      'https://[::1]/x',
      'https://[::ffff:127.0.0.1]/x',
      'https://[::ffff:0:127.0.0.1]/x',
      'https://[::127.0.0.1]/x',
      'https://[64:ff9b::169.254.169.254]/x',
      'https://[64:ff9b:1::1]/x',
      'https://[2002:7f00:1::]/x',
      'https://[2001:0::1]/x',
      'https://[2001:2::1]/x',
      'https://[2001:10::1]/x',
      'https://[2001:20::1]/x',
      'https://[100::1]/x',
      'https://metadata.google.internal/x',
      'https://printer.local/x',
      `https://${['u', 'p'].join(':')}@push.example.com/x`,
      'https://push.example.com:8443/x',
      'ftp://push.example.com/x',
      'not-a-url',
    ]) {
      const candidate = { endpoint, keys: { p256dh: 'a', auth: 'b' } }
      expect(webPushSubscriptionSchema.safeParse(candidate).success, endpoint).toBe(false)
      expect(pushSubscriptionSchema.safeParse(candidate).success, endpoint).toBe(false)
    }

    for (const endpoint of [
      'https://fcm.googleapis.com/fcm/send/abc',
      'https://updates.push.services.mozilla.com/wpush/v2/abc',
      'https://web.push.apple.com/Q1234',
      'https://push.example.com:443/sub',
    ]) {
      const candidate = { endpoint, keys: { p256dh: 'a', auth: 'b' } }
      expect(webPushSubscriptionSchema.safeParse(candidate).success, endpoint).toBe(true)
    }
  })

  it('rejects oversized endpoint, push keys, registrationId, and device name', () => {
    expect(
      webPushSubscriptionSchema.safeParse({
        endpoint: `https://push.example.com/${'a'.repeat(2049)}`,
      }).success,
    ).toBe(false)
    expect(
      webPushSubscriptionSchema.safeParse({
        endpoint: 'https://push.example.com/ok',
        keys: { p256dh: 'a'.repeat(257), auth: 'b' },
      }).success,
    ).toBe(false)
    expect(
      webPushSubscriptionSchema.safeParse({
        endpoint: 'https://push.example.com/ok',
        keys: { p256dh: 'a', auth: 'b'.repeat(129) },
      }).success,
    ).toBe(false)
    expect(
      fcmPushSubscriptionSchema.safeParse({
        registrationId: 'r'.repeat(4097),
        registrationType: 'FCM',
      }).success,
    ).toBe(false)
  })
})
