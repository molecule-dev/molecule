/**
 * End-to-end egress test: everything the provider puts in `window.dataLayer` — the queue gtag.js
 * serializes into its hits — through the real `@molecule/app-analytics` core AND through the
 * provider directly (no core redaction in front of it).
 *
 * gtag.js itself was checked against these assumptions (in jsdom, with Google's live script):
 * it sends `location.href` and `document.referrer` raw unless `page_location` / `page_referrer`
 * are set at global (`set`) scope, which then also reach automatic events such as
 * `user_engagement`; and it ignores data layer entries that are not `Arguments` objects.
 *
 * @module
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { AnalyticsProvider } from '@molecule/app-analytics'

import type { createProvider as CreateProvider } from '../provider.js'
import { installFakePage } from './fake-page.js'

const ID = 'G-EGRESS1234'
const CREDENTIALS = [
  'ga4-sdk-secret',
  'ga4-referrer-secret',
  'fragment-secret',
  'late-password-secret',
  'header-secret',
  'link-secret',
  'oauth-code-secret',
  'nested-token-secret',
]
const PERSONAL = ['jane@example.test', 'jane%40example.test', 'Jane Doe', '555 0100']

let createProvider: typeof CreateProvider

beforeEach(async () => {
  vi.resetModules()
  ;({ createProvider } = await import('../provider.js'))
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

const session = async (
  send: Pick<AnalyticsProvider, 'identify' | 'track' | 'page'>,
): Promise<void> => {
  await send.identify({
    userId: 'u-1',
    email: 'jane@example.test',
    name: 'Jane Doe',
    traits: { plan: 'pro', phone: '+1 555 0100', invited_by: 'jane%40example.test' },
  })
  await send.track({
    name: 'callback.completed',
    properties: {
      safe: 'byte-for-byte',
      password: 'late-password-secret',
      headers: { Authorization: 'Bearer header-secret' },
      link: 'https://x.example.test/?access_token=link-secret&keep=1',
      contact_email: 'jane@example.test',
      note: 'reply to jane@example.test',
      nested: { deeper: { token: 'nested-token-secret', ok: 'nested-ok' } },
    },
  })
  await send.page({ path: '/next', url: '/next?code=oauth-code-secret&tab=2', name: 'Next' })
}

const scenario = async (route: 'core' | 'direct'): Promise<string> => {
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  const page = installFakePage({
    href: 'https://app.example.test/callback?token=ga4-sdk-secret&view=full#access_token=fragment-secret',
    referrer: 'https://ref.example.test/start?session=ga4-referrer-secret&safe=1',
    title: 'Welcome back <jane@example.test>',
  })
  const ga4 = createProvider({ measurementId: ID })
  if (route === 'core') {
    const analytics = await import('@molecule/app-analytics')
    analytics.setProvider(ga4)
    await session(analytics)
  } else {
    await session(ga4)
  }
  return JSON.stringify(page.commands())
}

describe.each(['core', 'direct'] as const)('dataLayer egress via %s', (route) => {
  it('carries no credential and no personal data, and keeps the safe values', async () => {
    const serialized = await scenario(route)

    for (const value of [...CREDENTIALS, ...PERSONAL]) expect(serialized).not.toContain(value)
    for (const value of [
      'byte-for-byte',
      'view=full',
      'safe=1',
      'keep=1',
      'tab=2',
      'nested-ok',
      'u-1',
      'pro',
    ]) {
      expect(serialized).toContain(value)
    }
    expect(serialized).toContain('callback_completed')
    expect(serialized).toContain('https://app.example.test/next?code=[REDACTED]&tab=2')
  })
})
