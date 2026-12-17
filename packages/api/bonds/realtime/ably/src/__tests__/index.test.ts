/**
 * Tests for the package barrel: every public entry point is exported.
 */
import { describe, expect, it } from 'vitest'

import * as ably from '../index.js'

describe('@molecule/api-realtime-ably barrel', () => {
  it('exports the provider factory, the default provider and the helpers', () => {
    expect(typeof ably.createProvider).toBe('function')
    expect(typeof ably.provider.broadcast).toBe('function')
    expect(typeof ably.provider.createTokenRequest).toBe('function')
    expect(typeof ably.AblyApiError).toBe('function')
    expect(typeof ably.ablyRequest).toBe('function')
    expect(typeof ably.ablyList).toBe('function')
    expect(typeof ably.resolveAblyKey).toBe('function')
    expect(typeof ably.canonicalAblyCapability).toBe('function')
    expect(typeof ably.signAblyTokenRequest).toBe('function')
    expect(typeof ably.encodeAblyData).toBe('function')
    expect(typeof ably.decodeAblyData).toBe('function')
    expect(typeof ably.verifyAblyWebhookSignature).toBe('function')
    expect(typeof ably.parseAblyWebhook).toBe('function')
    expect(ably.ABLY_DEFAULT_BASE_URL).toBe('https://rest.ably.io')
    expect(ably.ABLY_SIGNATURE_HEADER).toBe('x-ably-signature')
    expect(ably.realtimeAblySecretDefinitions.map(({ key }) => key)).toEqual([
      'ABLY_API_KEY',
      'ABLY_BASE_URL',
    ])
  })
})
