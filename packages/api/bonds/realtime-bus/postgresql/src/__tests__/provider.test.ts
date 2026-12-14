import { EventEmitter } from 'node:events'

import { afterEach, describe, expect, it, vi } from 'vitest'

import type { RealtimeBusMessage } from '@molecule/api-realtime'

import {
  createProvider,
  DEFAULT_CHANNEL,
  POSTGRES_NOTIFY_MAX_BYTES,
  validateChannelName,
} from '../provider.js'
import { deriveRealtimeSsl } from '../ssl.js'
import type { PostgresListenClient, PostgresQueryRunner } from '../types.js'

class FakeListenClient extends EventEmitter implements PostgresListenClient {
  public connected = false
  public ended = false
  public queries: Array<{ text: string; values?: unknown[] }> = []
  public failConnect = false

  async connect(): Promise<void> {
    if (this.failConnect) throw new Error('connect failed')
    this.connected = true
  }

  async query(text: string, values?: unknown[]): Promise<void> {
    this.queries.push({ text, values })
  }

  async end(): Promise<void> {
    this.ended = true
  }
}

describe('@molecule/api-realtime-bus-postgresql', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  describe('validateChannelName', () => {
    it('accepts valid PostgreSQL unquoted identifiers', () => {
      expect(validateChannelName(DEFAULT_CHANNEL)).toBe(DEFAULT_CHANNEL)
      expect(validateChannelName('_events_123')).toBe('_events_123')
    })

    it('rejects SQL injection attempts, spaces, hyphens, and overlong names', () => {
      expect(() => validateChannelName('foo; DROP TABLE users;--')).toThrow(/Invalid PostgreSQL/)
      expect(() => validateChannelName('bad-channel')).toThrow(/Invalid PostgreSQL/)
      expect(() => validateChannelName('1starts_with_digit')).toThrow(/Invalid PostgreSQL/)
      expect(() => validateChannelName('a'.repeat(64))).toThrow(/Invalid PostgreSQL/)
    })
  })

  it('publishes serialized messages via parameterized pg_notify', async () => {
    const query = vi.fn().mockResolvedValue(undefined)
    const pool: PostgresQueryRunner = { query }
    const bus = createProvider({ pool, channel: 'mail_events' })

    const msg: RealtimeBusMessage = {
      type: 'broadcast',
      roomId: 'user:42',
      event: 'mail:changed',
      data: { seq: 7 },
      originId: 'inst-1',
    }
    await bus.publish(msg)

    expect(query).toHaveBeenCalledWith('SELECT pg_notify($1, $2)', [
      'mail_events',
      JSON.stringify(msg),
    ])
    await bus.close()
  })

  it('rejects payloads exceeding PostgreSQL NOTIFY byte limit before querying', async () => {
    const query = vi.fn().mockResolvedValue(undefined)
    const bus = createProvider({ pool: { query } })

    const huge: RealtimeBusMessage = {
      type: 'broadcast',
      roomId: 'r',
      event: 'e',
      data: 'x'.repeat(POSTGRES_NOTIFY_MAX_BYTES),
    }

    await expect(bus.publish(huge)).rejects.toThrow(RangeError)
    expect(query).not.toHaveBeenCalled()
    await bus.close()
  })

  it('listens on channel, delivers valid messages, ignores malformed or foreign channel payloads, and cleans up on unsubscribe', async () => {
    const client = new FakeListenClient()
    const bus = createProvider({
      channel: 'rt_test',
      clientFactory: () => client,
    })

    const received: RealtimeBusMessage[] = []
    const unsub = await bus.subscribe((m) => received.push(m))

    expect(client.connected).toBe(true)
    expect(client.queries).toEqual([{ text: 'LISTEN rt_test', values: undefined }])

    const valid: RealtimeBusMessage = { type: 'disconnectUser', userId: 'u-1', reason: 'logout' }
    client.emit('notification', { channel: 'rt_test', payload: JSON.stringify(valid) })
    client.emit('notification', { channel: 'other_channel', payload: JSON.stringify(valid) })
    client.emit('notification', { channel: 'rt_test', payload: '{not-json' })
    client.emit('notification', {
      channel: 'rt_test',
      payload: JSON.stringify({ type: 'unknown' }),
    })

    expect(received).toEqual([valid])

    if (typeof unsub === 'function') unsub()
    expect(client.ended).toBe(true)
    await bus.close()
  })

  it('reconnects and re-issues LISTEN when the connection drops unexpectedly', async () => {
    vi.useFakeTimers()
    const clients: FakeListenClient[] = []
    const bus = createProvider({
      channel: 'rt_reconnect',
      reconnectDelayMs: 50,
      maxReconnectDelayMs: 200,
      clientFactory: () => {
        const c = new FakeListenClient()
        clients.push(c)
        return c
      },
    })

    const received: RealtimeBusMessage[] = []
    await bus.subscribe((m) => received.push(m))
    expect(clients).toHaveLength(1)

    // Simulate connection drop
    clients[0].emit('end')
    await vi.advanceTimersByTimeAsync(60)

    expect(clients).toHaveLength(2)
    expect(clients[1].queries).toEqual([{ text: 'LISTEN rt_reconnect', values: undefined }])

    const msg: RealtimeBusMessage = { type: 'sendTo', clientId: 'c1', event: 'ping', data: 1 }
    clients[1].emit('notification', { channel: 'rt_reconnect', payload: JSON.stringify(msg) })
    expect(received).toEqual([msg])

    await bus.close()
    expect(clients[1].ended).toBe(true)
  })

  it('refuses publish and subscribe after close()', async () => {
    const bus = createProvider({ pool: { query: vi.fn() } })
    await bus.close()
    await expect(bus.publish({ type: 'disconnect', clientId: 'c1' })).rejects.toThrow(/closed/)
    await expect(bus.subscribe(() => {})).rejects.toThrow(/closed/)
  })

  it('invokes onListening on initial connect and reconnect, and closes errored LISTEN clients', async () => {
    vi.useFakeTimers()
    const clients: FakeListenClient[] = []
    const listenEvents: Array<{ channel: string; reconnected: boolean }> = []
    const bus = createProvider({
      channel: 'rt_hooks',
      reconnectDelayMs: 50,
      maxReconnectDelayMs: 200,
      onListening: (info) => {
        listenEvents.push(info)
      },
      clientFactory: () => {
        const c = new FakeListenClient()
        clients.push(c)
        return c
      },
    })

    await bus.subscribe(() => {})
    expect(listenEvents).toEqual([{ channel: 'rt_hooks', reconnected: false }])

    // Emit an error on the active LISTEN client: must end() the errored client and reconnect.
    clients[0].emit('error', new Error('connection reset'))
    expect(clients[0].ended).toBe(true)

    await vi.advanceTimersByTimeAsync(60)
    expect(clients).toHaveLength(2)
    expect(listenEvents).toEqual([
      { channel: 'rt_hooks', reconnected: false },
      { channel: 'rt_hooks', reconnected: true },
    ])

    await bus.close()
  })

  it('keeps subscriber registered and retries when retryInitialConnect is enabled', async () => {
    vi.useFakeTimers()
    const clients: FakeListenClient[] = []
    let attempt = 0
    const bus = createProvider({
      channel: 'rt_retry_init',
      reconnectDelayMs: 50,
      maxReconnectDelayMs: 200,
      retryInitialConnect: true,
      clientFactory: () => {
        const c = new FakeListenClient()
        if (attempt === 0) c.failConnect = true
        attempt += 1
        clients.push(c)
        return c
      },
    })

    const received: RealtimeBusMessage[] = []
    await bus.subscribe((m) => received.push(m))
    expect(clients).toHaveLength(1)
    expect(clients[0].ended).toBe(true)

    await vi.advanceTimersByTimeAsync(60)
    expect(clients).toHaveLength(2)
    expect(clients[1].connected).toBe(true)

    const msg: RealtimeBusMessage = {
      type: 'disconnectUser',
      userId: 'u-1',
      excludeDeviceId: 'dev-keep',
      reason: 'password_changed',
    }
    clients[1].emit('notification', { channel: 'rt_retry_init', payload: JSON.stringify(msg) })
    expect(received).toEqual([msg])

    await bus.close()
  })

  it('derives verify-by-default TLS settings from PostgreSQL connection URLs', () => {
    expect(deriveRealtimeSsl('postgres://localhost:5432/app')).toBe(false)
    expect(deriveRealtimeSsl('postgres://127.0.0.1:5432/app')).toBe(false)
    expect(deriveRealtimeSsl('postgres:///app')).toBe(false)
    expect(deriveRealtimeSsl('postgres://db.example.com:5432/app?sslmode=disable')).toBe(false)
    expect(deriveRealtimeSsl('postgres://db.example.com:5432/app')).toBe(true)
    expect(deriveRealtimeSsl('postgres://db.example.com:5432/app?sslmode=no-verify')).toEqual({
      rejectUnauthorized: false,
    })
  })
})
