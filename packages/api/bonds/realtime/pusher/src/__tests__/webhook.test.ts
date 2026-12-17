/**
 * Tests for reading Pusher webhook headers and payloads.
 *
 * @see https://pusher.com/docs/channels/server_api/webhooks/
 *
 * @module
 */

import { describe, expect, it } from 'vitest'

import { PusherWebhookError } from '../errors.js'
import { parseWebhookPayload, readHeader } from '../webhook.js'

describe('readHeader', () => {
  it('matches the name case-insensitively', () => {
    expect(readHeader({ 'X-Pusher-Key': 'k' }, 'x-pusher-key')).toBe('k')
    expect(readHeader({ 'x-pusher-key': 'k' }, 'x-pusher-key')).toBe('k')
  })

  it('takes the first value of a repeated header', () => {
    expect(readHeader({ 'x-pusher-signature': ['a', 'b'] }, 'x-pusher-signature')).toBe('a')
  })

  it('returns undefined when the header is absent or empty', () => {
    expect(readHeader({}, 'x-pusher-key')).toBeUndefined()
    expect(readHeader({ 'x-pusher-key': undefined }, 'x-pusher-key')).toBeUndefined()
    expect(readHeader({ 'x-pusher-key': [] }, 'x-pusher-key')).toBeUndefined()
  })
})

describe('parseWebhookPayload', () => {
  it('reads every documented event type', () => {
    const webhook = parseWebhookPayload(
      JSON.stringify({
        time_ms: 1_700_000_000_000,
        events: [
          { name: 'channel_occupied', channel: 'private-room-channel=3Ageneral' },
          { name: 'channel_vacated', channel: 'private-client-1234.5678' },
          { name: 'member_added', channel: 'presence-room-lobby', user_id: '1234.5678' },
          {
            name: 'client_event',
            channel: 'private-room-lobby',
            event: 'client-typing',
            data: '{"typing":true}',
            socket_id: '1111.2222',
          },
          { name: 'subscription_count', channel: 'private-room-lobby', subscription_count: 3 },
          { name: 'cache_miss', channel: 'cache-foo' },
        ],
      }),
    )

    expect(webhook).toEqual({
      timeMs: 1_700_000_000_000,
      events: [
        {
          name: 'channel_occupied',
          channel: 'private-room-channel=3Ageneral',
          room: 'channel:general',
        },
        { name: 'channel_vacated', channel: 'private-client-1234.5678', clientId: '1234.5678' },
        {
          name: 'member_added',
          channel: 'presence-room-lobby',
          room: 'lobby',
          userId: '1234.5678',
        },
        {
          name: 'client_event',
          channel: 'private-room-lobby',
          room: 'lobby',
          clientId: '1111.2222',
          event: 'client-typing',
          data: { typing: true },
        },
        {
          name: 'subscription_count',
          channel: 'private-room-lobby',
          room: 'lobby',
          subscriptionCount: 3,
        },
        { name: 'cache_miss', channel: 'cache-foo' },
      ],
    })
  })

  it("lets a client event's socket_id name the sender over the channel owner", () => {
    const { events } = parseWebhookPayload(
      JSON.stringify({
        time_ms: 1,
        events: [
          {
            name: 'client_event',
            channel: 'private-client-1.1',
            event: 'client-x',
            socket_id: '2.2',
          },
        ],
      }),
    )
    expect(events[0]?.clientId).toBe('2.2')
  })

  it('keeps plain-text event data as sent', () => {
    const { events } = parseWebhookPayload(
      JSON.stringify({ time_ms: 1, events: [{ name: 'client_event', data: 'hello' }] }),
    )
    expect(events[0]?.data).toBe('hello')
  })

  it('keeps event data that is already structured, null included', () => {
    const { events } = parseWebhookPayload(
      JSON.stringify({
        time_ms: 1,
        events: [
          { name: 'client_event', data: { a: 1 } },
          { name: 'client_event', data: null },
        ],
      }),
    )
    expect(events.map((event) => event.data)).toEqual([{ a: 1 }, null])
    expect('data' in (events[1] ?? {})).toBe(true)
  })

  it('reads a subscription count sent as digits and ignores one that is not a count', () => {
    const { events } = parseWebhookPayload(
      JSON.stringify({
        time_ms: 1,
        events: [
          { name: 'subscription_count', subscription_count: '12' },
          { name: 'subscription_count', subscription_count: -1 },
          { name: 'subscription_count', subscription_count: 'many' },
          { name: 'subscription_count', subscription_count: 1.5 },
        ],
      }),
    )
    expect(events.map((event) => event.subscriptionCount)).toEqual([
      12,
      undefined,
      undefined,
      undefined,
    ])
  })

  it('skips entries that are not events', () => {
    const { events } = parseWebhookPayload(
      JSON.stringify({ time_ms: 1, events: [null, 'x', [], { channel: 'a' }, { name: 'ok' }] }),
    )
    expect(events).toEqual([{ name: 'ok' }])
  })

  it('ignores fields of the wrong type', () => {
    const { events } = parseWebhookPayload(
      JSON.stringify({
        time_ms: 1,
        events: [{ name: 'member_added', channel: 7, user_id: 7, socket_id: 7, event: 7 }],
      }),
    )
    expect(events).toEqual([{ name: 'member_added' }])
  })

  it('throws a 400 PusherWebhookError carrying the cause for a body that is not JSON', () => {
    let caught: unknown
    try {
      parseWebhookPayload('{not json')
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(PusherWebhookError)
    expect(caught).toMatchObject({ statusCode: 400, errorKey: 'realtime.webhookRejected' })
    expect(caught instanceof Error ? caught.cause : undefined).toBeInstanceOf(SyntaxError)
  })

  it('throws a 400 PusherWebhookError for JSON that is not a webhook', () => {
    for (const body of [
      '[]',
      'null',
      '{"events":[]}',
      '{"time_ms":"1","events":[]}',
      '{"time_ms":1}',
    ]) {
      expect(() => parseWebhookPayload(body)).toThrow(PusherWebhookError)
      expect(() => parseWebhookPayload(body)).toThrow('has no time_ms / events')
    }
  })
})
