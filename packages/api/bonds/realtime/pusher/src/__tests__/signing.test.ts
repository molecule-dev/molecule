/**
 * Tests for the Pusher signature primitives.
 *
 * The REST and channel-authorization vectors are the worked examples in
 * Pusher's own documentation (key `278d425bdf160c739803`, secret
 * `7ad3773142a6692b25b8`), so a wrong string-to-sign fails here and not at
 * Pusher with a bare 401.
 *
 * @see https://pusher.com/docs/channels/library_auth_reference/rest-api/
 * @see https://pusher.com/docs/channels/library_auth_reference/auth-signatures/
 *
 * @module
 */

import type * as NodeCrypto from 'node:crypto'

import { beforeEach, describe, expect, it, vi } from 'vitest'

const { timingSafeEqualSpy } = vi.hoisted(() => ({ timingSafeEqualSpy: vi.fn() }))

vi.mock('node:crypto', async (importOriginal) => {
  const actual = await importOriginal<typeof NodeCrypto>()
  timingSafeEqualSpy.mockImplementation(actual.timingSafeEqual)
  return { ...actual, timingSafeEqual: timingSafeEqualSpy }
})

import { createHash, createHmac } from 'node:crypto'

import {
  hmacSha256Hex,
  md5Hex,
  signChannelAuth,
  signRequestQuery,
  signUserAuth,
  verifyWebhookSignature,
} from '../signing.js'

/** Pusher's documented example credentials. */
const DOC_KEY = '278d425bdf160c739803'
const DOC_SECRET = '7ad3773142a6692b25b8'

/** The documented `POST /apps/3/events` body. */
const DOC_BODY = '{"name":"foo","channels":["project-3"],"data":"{\\"some\\":\\"data\\"}"}'

beforeEach(() => {
  timingSafeEqualSpy.mockClear()
})

describe('md5Hex', () => {
  it("matches the body_md5 of Pusher's documented request", () => {
    expect(md5Hex(DOC_BODY)).toBe('ec365a775a4cd0599faeb73354201b6f')
  })

  it('hashes the UTF-8 bytes of the body', () => {
    const utf8 = createHash('md5')
      .update(Uint8Array.from([0xc3, 0xa9]))
      .digest('hex')
    const latin1 = createHash('md5')
      .update(Uint8Array.from([0xe9]))
      .digest('hex')
    expect(md5Hex('é')).toBe(utf8)
    expect(md5Hex('é')).not.toBe(latin1)
    expect(md5Hex('')).toBe('d41d8cd98f00b204e9800998ecf8427e')
  })
})

describe('hmacSha256Hex', () => {
  it('signs strings and raw bytes identically', () => {
    const text = hmacSha256Hex('secret', 'payload')
    expect(text).toMatch(/^[0-9a-f]{64}$/)
    expect(hmacSha256Hex('secret', new TextEncoder().encode('payload'))).toBe(text)
  })
})

describe('signRequestQuery', () => {
  it("reproduces Pusher's documented REST signature", () => {
    const query = signRequestQuery({
      method: 'POST',
      path: '/apps/3/events',
      key: DOC_KEY,
      secret: DOC_SECRET,
      body: DOC_BODY,
      timestampSeconds: 1353088179,
    })
    expect(query).toBe(
      'auth_key=278d425bdf160c739803&auth_timestamp=1353088179&auth_version=1.0' +
        '&body_md5=ec365a775a4cd0599faeb73354201b6f' +
        '&auth_signature=da454824c97ba181a32ccc17a72625ba02771f50b50e1e7430e47a1f3f457e6c',
    )
  })

  it('omits body_md5 when there is no body', () => {
    const query = new URLSearchParams(
      signRequestQuery({
        method: 'GET',
        path: '/apps/3/channels',
        key: 'k',
        secret: 's',
        timestampSeconds: 1,
      }),
    )
    expect(query.has('body_md5')).toBe(false)
    expect(query.get('auth_signature')).toBe(
      createHmac('sha256', 's')
        .update('GET\n/apps/3/channels\nauth_key=k&auth_timestamp=1&auth_version=1.0')
        .digest('hex'),
    )
  })

  it('signs extra params sorted and unescaped, and sends them escaped', () => {
    const query = signRequestQuery({
      method: 'GET',
      path: '/apps/3/channels',
      key: 'k',
      secret: 's',
      params: { filter_by_prefix: 'private-room-a=3Ab', Info: 'user_count,subscription_count' },
      timestampSeconds: 7,
    })
    const stringToSign =
      'GET\n/apps/3/channels\n' +
      'auth_key=k&auth_timestamp=7&auth_version=1.0' +
      '&filter_by_prefix=private-room-a=3Ab&info=user_count,subscription_count'
    expect(query).toBe(
      'auth_key=k&auth_timestamp=7&auth_version=1.0' +
        '&filter_by_prefix=private-room-a%3D3Ab&info=user_count%2Csubscription_count' +
        `&auth_signature=${createHmac('sha256', 's').update(stringToSign).digest('hex')}`,
    )
  })

  it('never lets a caller param replace an auth param', () => {
    const query = new URLSearchParams(
      signRequestQuery({
        method: 'GET',
        path: '/apps/3/channels',
        key: 'real-key',
        secret: 's',
        params: { auth_key: 'forged', auth_timestamp: '0' },
        timestampSeconds: 99,
      }),
    )
    expect(query.get('auth_key')).toBe('real-key')
    expect(query.get('auth_timestamp')).toBe('99')
  })
})

describe('signChannelAuth', () => {
  it("reproduces Pusher's documented private-channel signature", () => {
    expect(
      signChannelAuth({
        key: DOC_KEY,
        secret: DOC_SECRET,
        socketId: '1234.1234',
        channelName: 'private-foobar',
      }),
    ).toBe(`${DOC_KEY}:58df8b0c36d6982b82c3ecf6b4662e34fe8c25bba48f5369f135bf843651c3a4`)
  })

  it("reproduces Pusher's documented presence-channel signature", () => {
    expect(
      signChannelAuth({
        key: DOC_KEY,
        secret: DOC_SECRET,
        socketId: '1234.1234',
        channelName: 'presence-foobar',
        channelData: '{"user_id":10,"user_info":{"name":"Mr. Channels"}}',
      }),
    ).toBe(`${DOC_KEY}:31935e7d86dba64c2a90aed31fdc61869f9b22ba9d8863bba239c03ca481bc80`)
  })
})

describe('signUserAuth', () => {
  it('signs <socket_id>::user::<user_data>', () => {
    const userData = '{"id":"12345"}'
    expect(signUserAuth({ key: 'k', secret: 's', socketId: '1234.1234', userData })).toBe(
      `k:${createHmac('sha256', 's').update(`1234.1234::user::${userData}`).digest('hex')}`,
    )
  })
})

describe('verifyWebhookSignature', () => {
  const body = '{"time_ms":1,"events":[]}'
  const signature = createHmac('sha256', 'secret').update(body).digest('hex')

  it('accepts the HMAC-SHA256 of the raw body, compared in constant time', () => {
    expect(verifyWebhookSignature({ secret: 'secret', rawBody: body, signature })).toBe(true)
    expect(timingSafeEqualSpy).toHaveBeenCalledTimes(1)
  })

  it('accepts a raw byte body', () => {
    const rawBody = new TextEncoder().encode(body)
    expect(verifyWebhookSignature({ secret: 'secret', rawBody, signature })).toBe(true)
  })

  it('tolerates an uppercase or padded header value', () => {
    expect(
      verifyWebhookSignature({
        secret: 'secret',
        rawBody: body,
        signature: ` ${signature.toUpperCase()} `,
      }),
    ).toBe(true)
  })

  it('rejects a signature made with another secret', () => {
    const forged = createHmac('sha256', 'other').update(body).digest('hex')
    expect(verifyWebhookSignature({ secret: 'secret', rawBody: body, signature: forged })).toBe(
      false,
    )
    expect(timingSafeEqualSpy).toHaveBeenCalledTimes(1)
  })

  it('rejects a body that changed after signing', () => {
    expect(verifyWebhookSignature({ secret: 'secret', rawBody: `${body} `, signature })).toBe(false)
  })

  it('rejects a signature of the wrong length without throwing', () => {
    expect(
      verifyWebhookSignature({ secret: 'secret', rawBody: body, signature: signature.slice(1) }),
    ).toBe(false)
    expect(verifyWebhookSignature({ secret: 'secret', rawBody: body, signature: '' })).toBe(false)
    // timingSafeEqual throws on unequal lengths, so it must not be reached.
    expect(timingSafeEqualSpy).not.toHaveBeenCalled()
  })
})
