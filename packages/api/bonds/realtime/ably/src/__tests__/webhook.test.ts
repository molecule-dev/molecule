/**
 * Tests for Ably webhook signature verification and body parsing.
 */
import { describe, expect, it } from 'vitest'

import {
  ABLY_SIGNATURE_HEADER,
  parseAblyWebhook,
  toAblyPresenceAction,
  verifyAblyWebhookSignature,
} from '../webhook.js'

const BODY = '{"hello":"world"}'
const SIGNATURE = '9F2TBpF4OOxNaE4UvE3FX33Z6VNDgzmYx00gXBaJe48='

describe('verifyAblyWebhookSignature', () => {
  it('accepts the base64 HMAC-SHA256 of the raw body (fixed vector)', () => {
    expect(verifyAblyWebhookSignature(BODY, SIGNATURE, 'keySecret')).toBe(true)
  })

  it('accepts the raw body as bytes and a signature with surrounding whitespace', () => {
    expect(verifyAblyWebhookSignature(Buffer.from(BODY), ` ${SIGNATURE} `, 'keySecret')).toBe(true)
  })

  it('fails closed for a wrong secret, a changed body or a re-serialized body', () => {
    expect(verifyAblyWebhookSignature(BODY, SIGNATURE, 'otherSecret')).toBe(false)
    expect(verifyAblyWebhookSignature('{"hello":"World"}', SIGNATURE, 'keySecret')).toBe(false)
    expect(verifyAblyWebhookSignature('{ "hello": "world" }', SIGNATURE, 'keySecret')).toBe(false)
  })

  it('fails closed for a missing, short or malformed signature and a missing secret', () => {
    expect(verifyAblyWebhookSignature(BODY, '', 'keySecret')).toBe(false)
    expect(verifyAblyWebhookSignature(BODY, SIGNATURE, '')).toBe(false)
    expect(verifyAblyWebhookSignature(BODY, 'c2hvcnQ=', 'keySecret')).toBe(false)
    expect(verifyAblyWebhookSignature(BODY, '!!!not-base64!!!', 'keySecret')).toBe(false)
  })

  it('reads the signature from the lower-case header name', () => {
    expect(ABLY_SIGNATURE_HEADER).toBe('x-ably-signature')
  })
})

describe('toAblyPresenceAction', () => {
  it('maps the numeric wire codes', () => {
    expect([0, 1, 2, 3, 4].map(toAblyPresenceAction)).toEqual([
      'absent',
      'present',
      'enter',
      'leave',
      'update',
    ])
  })

  it('accepts action names and rejects anything else', () => {
    expect(toAblyPresenceAction('enter')).toBe('enter')
    expect(toAblyPresenceAction('leave')).toBe('leave')
    expect(toAblyPresenceAction('join')).toBeUndefined()
    expect(toAblyPresenceAction(5)).toBeUndefined()
    expect(toAblyPresenceAction(-1)).toBeUndefined()
    expect(toAblyPresenceAction(undefined)).toBeUndefined()
  })
})

describe('parseAblyWebhook', () => {
  it('reads messages and presence from a batched enveloped body', () => {
    const events = parseAblyWebhook({
      items: [
        {
          webhookId: 'w1',
          source: 'channel.message',
          data: {
            channelId: 'chat:1',
            messages: [
              {
                id: 'm1',
                name: 'message',
                clientId: 'user-1',
                connectionId: 'conn-1',
                timestamp: 1_700_000_000_000,
                data: '{"text":"hi"}',
                encoding: 'json',
              },
            ],
          },
        },
        {
          source: 'channel.presence',
          data: {
            channelId: 'chat:2',
            presence: [
              {
                clientId: 'user-2',
                connectionId: 'conn-2',
                action: 2,
                data: 'aGk=',
                encoding: 'base64',
              },
            ],
          },
        },
      ],
    })

    expect(events).toHaveLength(2)
    expect(events?.[0]).toEqual({
      kind: 'message',
      room: 'chat:1',
      clientId: 'user-1',
      connectionId: 'conn-1',
      id: 'm1',
      event: 'message',
      data: { text: 'hi' },
      timestamp: new Date(1_700_000_000_000),
    })
    const presence = events?.[1]
    expect(presence?.kind).toBe('presence')
    expect(presence?.room).toBe('chat:2')
    expect(presence?.clientId).toBe('user-2')
    expect(presence && presence.kind === 'presence' ? presence.action : undefined).toBe('enter')
    expect(presence?.data instanceof Uint8Array ? Buffer.from(presence.data).toString() : '').toBe(
      'hi',
    )
  })

  it('reads a single (non-batched) enveloped body', () => {
    expect(
      parseAblyWebhook({
        source: 'channel.presence',
        appId: 'appId',
        channel: 'lobby',
        presence: [{ clientId: 'user-3', action: 3 }],
      }),
    ).toEqual([
      { kind: 'presence', room: 'lobby', clientId: 'user-3', action: 'leave', data: undefined },
    ])
  })

  it('skips items without a channel, non-object entries and unknown presence actions', () => {
    expect(
      parseAblyWebhook({
        items: [
          null,
          'text',
          { data: null },
          { data: { channelId: '', messages: [{ name: 'x', clientId: 'c' }] } },
          {
            data: {
              channelId: 'room',
              messages: [7, { clientId: '' }],
              presence: [{ clientId: 'c', action: 9 }, 'bad'],
            },
          },
        ],
      }),
    ).toEqual([{ kind: 'message', room: 'room', event: '', data: undefined }])
  })

  it('returns no events for a single body on an empty channel or with no events', () => {
    expect(parseAblyWebhook({ source: 'channel.message', channel: '' })).toEqual([])
    expect(parseAblyWebhook({ source: 'channel.lifecycle', channel: 'room' })).toEqual([])
    expect(parseAblyWebhook({ items: [] })).toEqual([])
  })

  it('returns undefined for a body that is not an enveloped Ably webhook', () => {
    expect(parseAblyWebhook(undefined)).toBeUndefined()
    expect(parseAblyWebhook('text')).toBeUndefined()
    expect(parseAblyWebhook([{ items: [] }])).toBeUndefined()
    expect(parseAblyWebhook({ text: 'bare message data' })).toBeUndefined()
    expect(parseAblyWebhook({ channel: 'room' })).toBeUndefined()
  })
})
