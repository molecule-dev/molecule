/**
 * Tests for the NotificationPayload / SendOptions → OneSignal request body mapping.
 */

import { describe, expect, it } from 'vitest'

import type { DevicePushPlatform } from '@molecule/api-push-notifications'

import { buildOneSignalNotification } from '../notification.js'
import type { OneSignalTarget } from '../types.js'

const SUBSCRIPTION_ID = 'b2f7f966-d8cc-11e4-bed1-df8f05be55ba'
const target: OneSignalTarget = { subscriptionIds: [SUBSCRIPTION_ID] }

describe('buildOneSignalNotification — targeting', () => {
  it('targets subscription IDs with include_subscription_ids', () => {
    expect(buildOneSignalNotification(target, { title: 'Hi' })).toEqual({
      target_channel: 'push',
      include_subscription_ids: [SUBSCRIPTION_ID],
      contents: { en: 'Hi' },
    })
  })

  it('targets external IDs with include_aliases.external_id', () => {
    expect(
      buildOneSignalNotification({ externalIds: ['user-1', 'user-2'] }, { title: 'Hi' }),
    ).toEqual({
      target_channel: 'push',
      include_aliases: { external_id: ['user-1', 'user-2'] },
      contents: { en: 'Hi' },
    })
  })

  it.each([
    ['fcm', 'include_android_reg_ids'],
    ['apn', 'include_ios_tokens'],
    ['web', 'include_chrome_web_reg_ids'],
  ] as const)('targets raw %s tokens with %s', (platform, field) => {
    expect(buildOneSignalNotification({ tokens: ['tok-1'], platform }, { title: 'Hi' })).toEqual({
      target_channel: 'push',
      [field]: ['tok-1'],
      contents: { en: 'Hi' },
    })
  })

  it('uses exactly one targeting field per request', () => {
    const body = buildOneSignalNotification({ tokens: ['tok-1'], platform: 'apn' }, { title: 'Hi' })
    const targeting = Object.keys(body).filter((key) => key.startsWith('include_'))

    expect(targeting).toEqual(['include_ios_tokens'])
  })

  const targetsWithoutRecipients: Array<[string, OneSignalTarget]> = [
    ['an empty subscription ID list', { subscriptionIds: [] }],
    ['an empty external ID list', { externalIds: [] }],
    ['an empty token list', { tokens: [], platform: 'fcm' }],
    ['a blank recipient', { subscriptionIds: [SUBSCRIPTION_ID, '   '] }],
  ]

  it.each(targetsWithoutRecipients)('rejects %s', (_label, badTarget) => {
    expect(() => buildOneSignalNotification(badTarget, { title: 'Hi' })).toThrow(
      new TypeError(
        'OneSignal needs at least one recipient, and every recipient must be a non-empty string.',
      ),
    )
  })

  it('rejects a token platform outside fcm / apn / web', () => {
    const platform = 'windows' as DevicePushPlatform

    expect(() =>
      buildOneSignalNotification({ tokens: ['tok-1'], platform }, { title: 'Hi' }),
    ).toThrow("Unknown OneSignal token platform 'windows': use 'fcm', 'apn' or 'web'.")
  })
})

describe('buildOneSignalNotification — payload', () => {
  it('maps a full payload and every send option', () => {
    const body = buildOneSignalNotification(
      target,
      {
        title: 'Invoice paid',
        options: {
          body: '$49.00 received',
          icon: 'https://example.com/icon.png',
          image: 'https://example.com/banner.png',
          badge: '3',
          tag: 'billing-tag',
          data: { invoiceId: 42, nested: { ok: true }, route: '/billing' },
          actions: [
            { action: 'view', title: 'View', icon: 'ic_view' },
            { action: 'dismiss', title: 'Dismiss' },
          ],
          requireInteraction: true,
        },
      },
      { ttl: 120, urgency: 'high', topic: 'billing-update' },
    )

    expect(body).toEqual({
      target_channel: 'push',
      include_subscription_ids: [SUBSCRIPTION_ID],
      headings: { en: 'Invoice paid' },
      contents: { en: '$49.00 received' },
      priority: 10,
      chrome_web_icon: 'https://example.com/icon.png',
      firefox_icon: 'https://example.com/icon.png',
      large_icon: 'https://example.com/icon.png',
      chrome_web_image: 'https://example.com/banner.png',
      big_picture: 'https://example.com/banner.png',
      ios_attachments: { id: 'https://example.com/banner.png' },
      buttons: [
        { id: 'view', text: 'View', icon: 'ic_view' },
        { id: 'dismiss', text: 'Dismiss' },
      ],
      ios_badgeType: 'SetTo',
      ios_badgeCount: 3,
      data: { invoiceId: 42, nested: { ok: true }, route: '/billing' },
      ttl: 120,
      collapse_id: 'billing-update',
      web_push_topic: 'billing-update',
    })
  })

  it('sends a title-only payload as the message text, because OneSignal requires contents', () => {
    const body = buildOneSignalNotification(target, { title: 'Build finished' })

    expect(body.contents).toEqual({ en: 'Build finished' })
    expect(body).not.toHaveProperty('headings')
  })

  it('treats an empty body as no body', () => {
    const body = buildOneSignalNotification(target, { title: 'Ping', options: { body: '' } })

    expect(body.contents).toEqual({ en: 'Ping' })
    expect(body).not.toHaveProperty('headings')
  })

  it('sends a silent payload as a background notification with no visible fields', () => {
    const body = buildOneSignalNotification(
      target,
      {
        title: 'Sync',
        options: {
          silent: true,
          body: 'ignored',
          icon: 'https://example.com/icon.png',
          image: 'https://example.com/banner.png',
          badge: 'https://example.com/badge.png',
          actions: [{ action: 'open', title: 'Open' }],
          data: { sync: true },
        },
      },
      { urgency: 'high' },
    )

    expect(body).toEqual({
      target_channel: 'push',
      include_subscription_ids: [SUBSCRIPTION_ID],
      content_available: true,
      priority: 5,
      data: { sync: true },
    })
  })

  it('still sets a numeric iOS badge on a silent payload', () => {
    const body = buildOneSignalNotification(target, {
      title: 'Sync',
      options: { silent: true, badge: '7' },
    })

    expect(body.ios_badgeType).toBe('SetTo')
    expect(body.ios_badgeCount).toBe(7)
  })

  it('maps a non-numeric badge to the Chrome badge icon URL', () => {
    const body = buildOneSignalNotification(target, {
      title: 'Hi',
      options: { badge: 'https://example.com/badge.png' },
    })

    expect(body.chrome_web_badge).toBe('https://example.com/badge.png')
    expect(body).not.toHaveProperty('ios_badgeType')
    expect(body).not.toHaveProperty('ios_badgeCount')
  })

  it('keeps only the first 3 actions, the most OneSignal accepts', () => {
    const body = buildOneSignalNotification(target, {
      title: 'Hi',
      options: {
        actions: ['a', 'b', 'c', 'd'].map((action) => ({ action, title: action.toUpperCase() })),
      },
    })

    expect(body.buttons).toEqual([
      { id: 'a', text: 'A' },
      { id: 'b', text: 'B' },
      { id: 'c', text: 'C' },
    ])
  })

  it('omits optional fields that are empty or absent', () => {
    const body = buildOneSignalNotification(
      target,
      { title: 'Hi', options: { body: 'There', data: {}, actions: [], icon: '', image: '' } },
      {},
    )

    expect(body).toEqual({
      target_channel: 'push',
      include_subscription_ids: [SUBSCRIPTION_ID],
      headings: { en: 'Hi' },
      contents: { en: 'There' },
    })
  })
})

describe('buildOneSignalNotification — send options', () => {
  it.each([
    ['high', 10],
    ['normal', 5],
    ['low', 5],
    ['very-low', 5],
  ] as const)('maps urgency %s to priority %i', (urgency, priority) => {
    expect(buildOneSignalNotification(target, { title: 'Hi' }, { urgency }).priority).toBe(priority)
  })

  it('leaves priority to the OneSignal default when no urgency is given', () => {
    expect(buildOneSignalNotification(target, { title: 'Hi' })).not.toHaveProperty('priority')
  })

  it.each([
    [0, 0],
    [59.9, 59],
    [-30, 0],
    [9_999_999, 2_419_200],
  ])('clamps ttl %d to %d seconds', (ttl, expected) => {
    expect(buildOneSignalNotification(target, { title: 'Hi' }, { ttl }).ttl).toBe(expected)
  })

  it('omits a ttl that is not a finite number', () => {
    expect(
      buildOneSignalNotification(target, { title: 'Hi' }, { ttl: Number.NaN }),
    ).not.toHaveProperty('ttl')
  })

  it('falls back to the payload tag for the collapse ID when no topic is given', () => {
    const body = buildOneSignalNotification(target, { title: 'Hi', options: { tag: 'chat-42' } })

    expect(body.collapse_id).toBe('chat-42')
    expect(body.web_push_topic).toBe('chat-42')
  })

  it('sets no collapse ID without a topic or tag', () => {
    const body = buildOneSignalNotification(target, { title: 'Hi' }, { topic: '' })

    expect(body).not.toHaveProperty('collapse_id')
    expect(body).not.toHaveProperty('web_push_topic')
  })
})
