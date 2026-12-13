import { EventEmitter } from 'node:events'

import { describe, expect, it, vi } from 'vitest'

import type { RealtimeBusMessage } from '@molecule/api-realtime'

import { createProvider, DEFAULT_CHANNEL } from '../provider.js'
import type { RedisPublisherClient, RedisSubscriberClient } from '../types.js'

class FakeSubscriber extends EventEmitter implements RedisSubscriberClient {
  public subscribedChannels: string[] = []
  public unsubscribedChannels: string[] = []
  public quitCalled = false

  async subscribe(channel: string): Promise<void> {
    this.subscribedChannels.push(channel)
  }

  async unsubscribe(channel: string): Promise<void> {
    this.unsubscribedChannels.push(channel)
  }

  async quit(): Promise<void> {
    this.quitCalled = true
  }
}

describe('@molecule/api-realtime-bus-redis', () => {
  it('publishes JSON-serialized messages on the configured channel', async () => {
    const publish = vi.fn().mockResolvedValue(1)
    const quit = vi.fn().mockResolvedValue('OK')
    const publisher: RedisPublisherClient = { publish, quit }

    const bus = createProvider({ publisher, channel: 'app:rt' })
    const msg: RealtimeBusMessage = {
      type: 'broadcast',
      roomId: 'room:1',
      event: 'updated',
      data: { id: 'abc' },
      originId: 'node-a',
    }
    await bus.publish(msg)

    expect(publish).toHaveBeenCalledWith('app:rt', JSON.stringify(msg))
    await bus.close()
    // Caller-owned client must not be quit by bus.close().
    expect(quit).not.toHaveBeenCalled()
  })

  it('subscribes on the default channel, dispatches valid messages, ignores malformed/foreign ones, and unsubscribes when last handler leaves', async () => {
    const subscriber = new FakeSubscriber()
    const bus = createProvider({ subscriber })

    const receivedA: RealtimeBusMessage[] = []
    const receivedB: RealtimeBusMessage[] = []
    const unsubA = await bus.subscribe((m) => receivedA.push(m))
    const unsubB = await bus.subscribe((m) => receivedB.push(m))

    expect(subscriber.subscribedChannels).toEqual([DEFAULT_CHANNEL])

    const valid: RealtimeBusMessage = { type: 'disconnectUser', userId: 'u-9', reason: 'revoked' }
    subscriber.emit('message', DEFAULT_CHANNEL, JSON.stringify(valid))
    subscriber.emit('message', 'other:channel', JSON.stringify(valid))
    subscriber.emit('message', DEFAULT_CHANNEL, 'not-json')
    subscriber.emit('message', DEFAULT_CHANNEL, JSON.stringify({ type: 'bogus' }))

    expect(receivedA).toEqual([valid])
    expect(receivedB).toEqual([valid])

    if (typeof unsubA === 'function') unsubA()
    expect(subscriber.unsubscribedChannels).toEqual([])

    if (typeof unsubB === 'function') unsubB()
    expect(subscriber.unsubscribedChannels).toEqual([DEFAULT_CHANNEL])

    await bus.close()
    expect(subscriber.quitCalled).toBe(false)
  })

  it('refuses publish and subscribe after close()', async () => {
    const bus = createProvider({
      publisher: { publish: vi.fn().mockResolvedValue(1), quit: vi.fn() },
    })
    await bus.close()
    await expect(bus.publish({ type: 'disconnect', clientId: 'c1' })).rejects.toThrow(/closed/)
    await expect(bus.subscribe(() => {})).rejects.toThrow(/closed/)
  })
})
