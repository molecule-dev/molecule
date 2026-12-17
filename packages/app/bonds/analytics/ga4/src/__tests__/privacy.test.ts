/**
 * Tests for the scrubbing and GA4 naming rules applied to every value the provider sends.
 *
 * @module
 */

import { describe, expect, it, vi } from 'vitest'

import { snapshotAnalyticsSdkUrls } from '@molecule/app-analytics'

import {
  containsEmail,
  isPiiField,
  redactCredentials,
  redactEmails,
  scrubText,
  toAbsoluteUrl,
  toEventName,
  toEventParams,
  toParamName,
  toUserProperties,
  toUserPropertyName,
} from '../privacy.js'

describe('GA4 names', () => {
  it.each([
    ['auth.login', 'auth_login'],
    ['sign-up started', 'sign_up_started'],
    ['café.ouvert', 'café_ouvert'],
    ['app.background', 'app_background'],
    ['page_view', 'page_view'],
    ['error', 'custom_error'],
    ['Session_Start', 'custom_Session_Start'],
    ['click', 'custom_click'],
    ['user_engagement', 'custom_user_engagement'],
    ['screen_view', 'custom_screen_view'],
    ['ga_custom', 'custom_ga_custom'],
    ['google_thing', 'custom_google_thing'],
    ['firebase_x', 'custom_firebase_x'],
    ['query_id_lookup', 'custom_query_id_lookup'],
    ['_private', 'custom__private'],
    ['404 shown', 'custom_404_shown'],
  ])('event %s → %s', (input, expected) => {
    expect(toEventName(input)).toBe(expected)
  })

  it('cuts event names to 40 characters without splitting a character', () => {
    expect(toEventName('a'.repeat(39) + '😀😀')).toBe('a'.repeat(39) + '_')
    expect(toEventName('é'.repeat(45))).toBe('é'.repeat(40))
  })

  it.each([
    ['order-total', 'order_total'],
    ['currency', 'currency'],
    ['value', 'value'],
    ['send_to', 'custom_send_to'],
    ['user_id', 'custom_user_id'],
    ['user_properties', 'custom_user_properties'],
    ['client_id', 'custom_client_id'],
    ['session_id', 'custom_session_id'],
    ['cookie_domain', 'custom_cookie_domain'],
    ['debug_mode', 'custom_debug_mode'],
    ['firebase_conversion', 'custom_firebase_conversion'],
    ['ga_session', 'custom_ga_session'],
  ])('parameter %s → %s', (input, expected) => {
    expect(toParamName(input)).toBe(expected)
  })

  it.each([
    ['plan', 'plan'],
    ['user_id', 'custom_user_id'],
    ['first_open_time', 'custom_first_open_time'],
    ['sid', 'custom_sid'],
    ['google_x', 'custom_google_x'],
    ['a_very_long_user_property_name', 'a_very_long_user_propert'],
  ])('user property %s → %s', (input, expected) => {
    expect(toUserPropertyName(input)).toBe(expected)
  })
})

describe('personal data', () => {
  it.each([
    'email',
    'Email',
    'userEmail',
    'contact_email',
    'email_address',
    'mail',
    'phone',
    'billingPhone',
    'phone_number',
    'mobile',
    'firstName',
    'last_name',
    'fullName',
    'surname',
    'street_address',
    'ip_address',
    'ip',
    'client_ip',
    'ssn',
    'dob',
    'birthDate',
    'date_of_birth',
  ])('%s is personal data', (field) => {
    expect(isPiiField(field)).toBe(true)
  })

  it.each(['plan', 'product_name', 'name', 'item_name', 'page_title', 'is_mobile_app', 'seats'])(
    '%s is not personal data on an event',
    (field) => {
      expect(isPiiField(field)).toBe(false)
    },
  )

  it('treats plain name fields as personal data on a person only', () => {
    for (const field of ['name', 'displayName', 'username', 'nick_name']) {
      expect(isPiiField(field, true)).toBe(true)
    }
    expect(isPiiField('plan_name', true)).toBe(false)
  })

  it('finds and removes email addresses, plain and percent-encoded', () => {
    expect(containsEmail('jane@example.test')).toBe(true)
    expect(containsEmail('jane%40example.test')).toBe(true)
    expect(containsEmail('u-123')).toBe(false)
    expect(containsEmail('user@localhost')).toBe(false)
    expect(containsEmail('https://[REDACTED]@host.example.test/')).toBe(false)
    expect(redactEmails('mail jane.doe+x@example.co.uk or bob%40example.test now')).toBe(
      'mail [REDACTED] or [REDACTED] now',
    )
    expect(redactEmails('https://app.example.test/invite?to=jane%40example.test&ok=1')).toBe(
      'https://app.example.test/invite?to=[REDACTED]&ok=1',
    )
  })

  it('gives the same answer on repeated calls (no regex state between calls)', () => {
    expect([1, 2, 3].map(() => containsEmail('jane@example.test'))).toEqual([true, true, true])
  })
})

describe('credential redaction', () => {
  it('redacts app fields the core scrubber would exempt at SDK positions', () => {
    // At the root of an SDK payload the core keeps `token`/`session_id` (SDK identifiers); app
    // data must never get that exemption.
    expect(snapshotAnalyticsSdkUrls({ token: 'kept-by-core', session_id: 's' })).toEqual({
      token: 'kept-by-core',
      session_id: 's',
    })
    expect(redactCredentials({ token: 'app-secret', session_id: 'app-session' })).toEqual({
      token: '[REDACTED]',
      session_id: '[REDACTED]',
    })
  })

  it('scrubs credentials and email addresses from text', () => {
    expect(
      scrubText(
        'https://' +
          'u:pw' +
          '@app.example.test/cb?token=t-secret&next=jane@example.test&view=full',
      ),
    ).toBe('https://[REDACTED]@app.example.test/cb?token=[REDACTED]&next=[REDACTED]&view=full')
  })

  it('resolves relative URLs against the page and leaves unresolvable input alone', () => {
    expect(toAbsoluteUrl('/a?b=1', 'https://app.example.test/x')).toBe(
      'https://app.example.test/a?b=1',
    )
    expect(toAbsoluteUrl('https://other.example/', 'https://app.example.test/')).toBe(
      'https://other.example/',
    )
    expect(toAbsoluteUrl('/a', undefined)).toBe('/a')
    expect(toAbsoluteUrl('/a', 'not a url')).toBe('/a')
  })
})

describe('toEventParams', () => {
  it('redacts credentials, drops personal data and reports each dropped field', () => {
    const onPii = vi.fn()
    const params = toEventParams(
      {
        password: 'pw-secret',
        apiKey: 'key-secret',
        headers: { Authorization: 'Bearer header-secret', accept: 'json' },
        link: 'https://x.example.test/?access_token=link-secret&safe=1',
        contact_email: 'jane@example.test',
        note: 'reply to jane@example.test',
        profile: { phone: '+1 555 0100', tier: 'gold' },
        email_verified: true,
        safe: 'byte-for-byte',
      },
      onPii,
    )

    expect(params).toEqual({
      password: '[REDACTED]',
      apiKey: '[REDACTED]',
      headers: '{"Authorization":"[REDACTED]","accept":"json"}',
      link: 'https://x.example.test/?access_token=[REDACTED]&safe=1',
      note: 'reply to [REDACTED]',
      profile: '{"tier":"gold"}',
      email_verified: true,
      safe: 'byte-for-byte',
    })
    expect(onPii.mock.calls).toEqual([['contact_email'], ['phone']])
  })

  it('keeps items flat and scrubbed', () => {
    const onPii = vi.fn()
    expect(
      toEventParams(
        {
          items: [
            {
              item_id: 'sku-1',
              'item-name': 'Widget',
              price: 3,
              buyer_email: 'a@b.example',
              meta: { a: 1 },
            },
          ],
        },
        onPii,
      ),
    ).toEqual({ items: [{ item_id: 'sku-1', item_name: 'Widget', price: 3, meta: '{"a":1}' }] })
    expect(onPii).toHaveBeenCalledWith('buyer_email')
  })

  it('returns an empty object for no properties', () => {
    expect(toEventParams(undefined, vi.fn())).toEqual({})
  })
})

describe('toUserProperties', () => {
  it('drops names and contact fields, keeps the rest as scalars', () => {
    const onPii = vi.fn()
    expect(
      toUserProperties(
        { name: 'Jane', email: 'jane@example.test', plan: 'pro', seats: 3, flags: ['beta'] },
        onPii,
      ),
    ).toEqual({ plan: 'pro', seats: 3, flags: '["beta"]' })
    expect(onPii.mock.calls).toEqual([['name'], ['email']])
  })
})
