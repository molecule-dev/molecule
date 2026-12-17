/**
 * Tests for Ably token request signing and the canonical capability text.
 */
import { createHmac } from 'node:crypto'

import { describe, expect, it } from 'vitest'

import { canonicalAblyCapability, signAblyTokenRequest } from '../token.js'

const KEY = { keyName: 'appId.keyId', keySecret: 'keySecret' }

const PARAMS = {
  clientId: 'user-1',
  capability: '{"chat:1":["presence","subscribe"]}',
  ttl: 3_600_000,
  timestamp: 1_700_000_000_000,
  nonce: '0123456789abcdef0123456789abcdef',
}

describe('canonicalAblyCapability', () => {
  it('writes compact JSON with channels and operations in lexicographic order', () => {
    expect(
      canonicalAblyCapability([
        ['room:b', ['subscribe', 'presence']],
        ['room:a', ['subscribe']],
      ]),
    ).toBe('{"room:a":["subscribe"],"room:b":["presence","subscribe"]}')
  })

  it('accepts Object.entries() and a Map', () => {
    const expected = '{"a":["publish"],"b":["subscribe"]}'
    expect(canonicalAblyCapability(Object.entries({ b: ['subscribe'], a: ['publish'] }))).toBe(
      expected,
    )
    expect(
      canonicalAblyCapability(
        new Map([
          ['b', ['subscribe']],
          ['a', ['publish']],
        ]),
      ),
    ).toBe(expected)
  })

  it('merges repeated channels and drops repeated operations', () => {
    expect(
      canonicalAblyCapability([
        ['chat', ['subscribe', 'subscribe']],
        ['chat', ['presence', 'subscribe']],
      ]),
    ).toBe('{"chat":["presence","subscribe"]}')
  })

  it('leaves out channels with no operations and returns {} when nothing is granted', () => {
    expect(canonicalAblyCapability([['chat', []]])).toBe('{}')
    expect(canonicalAblyCapability([])).toBe('{}')
    expect(
      canonicalAblyCapability([
        ['empty', []],
        ['chat', ['subscribe']],
      ]),
    ).toBe('{"chat":["subscribe"]}')
  })

  it('orders integer-like channel names as text, not as numbers', () => {
    expect(
      canonicalAblyCapability([
        ['9', ['subscribe']],
        ['10', ['subscribe']],
      ]),
    ).toBe('{"10":["subscribe"],"9":["subscribe"]}')
  })

  it('keeps a channel named __proto__ and escapes quotes in names', () => {
    const text = canonicalAblyCapability([
      ['__proto__', ['subscribe']],
      ['say "hi"', ['subscribe']],
    ])
    expect(text).toBe('{"__proto__":["subscribe"],"say \\"hi\\"":["subscribe"]}')
    expect(Object.keys(JSON.parse(text))).toEqual(['__proto__', 'say "hi"'])
  })
})

describe('signAblyTokenRequest', () => {
  it('signs the fields with HMAC-SHA256 of the key secret (fixed vector)', () => {
    const request = signAblyTokenRequest(KEY, PARAMS)

    expect(request).toEqual({
      keyName: 'appId.keyId',
      ttl: 3_600_000,
      capability: '{"chat:1":["presence","subscribe"]}',
      clientId: 'user-1',
      timestamp: 1_700_000_000_000,
      nonce: '0123456789abcdef0123456789abcdef',
      mac: 'iXHznXusMS1O+I3hC0FEBw0TkZKTJFeFlnd2QCq4uX8=',
    })
  })

  it('matches the token request spec: each field followed by a newline', () => {
    const request = signAblyTokenRequest(KEY, PARAMS)
    const signText =
      `appId.keyId\n3600000\n{"chat:1":["presence","subscribe"]}\nuser-1\n` +
      `1700000000000\n0123456789abcdef0123456789abcdef\n`

    expect(request.mac).toBe(createHmac('sha256', 'keySecret').update(signText).digest('base64'))
  })

  it('never puts the key secret in the token request', () => {
    expect(JSON.stringify(signAblyTokenRequest(KEY, PARAMS))).not.toContain('keySecret')
  })

  it('changes the signature when any signed field changes', () => {
    const base = signAblyTokenRequest(KEY, PARAMS).mac
    expect(signAblyTokenRequest(KEY, { ...PARAMS, nonce: 'ffffffffffffffff' }).mac).not.toBe(base)
    expect(signAblyTokenRequest(KEY, { ...PARAMS, clientId: 'user-2' }).mac).not.toBe(base)
    expect(signAblyTokenRequest(KEY, { ...PARAMS, ttl: 60_000 }).mac).not.toBe(base)
    expect(signAblyTokenRequest(KEY, { ...PARAMS, capability: '{"*":["*"]}' }).mac).not.toBe(base)
    expect(signAblyTokenRequest(KEY, { ...PARAMS, timestamp: 1 }).mac).not.toBe(base)
    expect(signAblyTokenRequest({ ...KEY, keySecret: 'other' }, PARAMS).mac).not.toBe(base)
  })
})
