/**
 * Redis pub/sub cross-instance realtime bus provider.
 *
 * Implements {@link RealtimeBus} from `@molecule/api-realtime` using separate
 * publisher and subscriber `ioredis` connections so Redis's subscriber-mode
 * constraint is respected automatically.
 *
 * @module
 */

import { Redis } from 'ioredis'

import { getLogger } from '@molecule/api-bond'
import type { RealtimeBus, RealtimeBusMessage } from '@molecule/api-realtime'

import type {
  RedisPublisherClient,
  RedisRealtimeBusConfig,
  RedisSubscriberClient,
} from './types.js'

const logger = getLogger()

/** Default Redis pub/sub channel name. */
export const DEFAULT_CHANNEL = 'molecule:realtime'

const VALID_MESSAGE_TYPES = new Set<RealtimeBusMessage['type']>([
  'broadcast',
  'sendTo',
  'disconnect',
  'disconnectUser',
])

const isRealtimeBusMessage = (value: unknown): value is RealtimeBusMessage => {
  if (!value || typeof value !== 'object') return false
  const candidate = value as { type?: unknown }
  return (
    typeof candidate.type === 'string' &&
    VALID_MESSAGE_TYPES.has(candidate.type as RealtimeBusMessage['type'])
  )
}

const parseBusMessage = (payload: string): RealtimeBusMessage | null => {
  if (!payload) return null
  let parsed: unknown
  try {
    parsed = JSON.parse(payload)
  } catch (_error) {
    // Malformed JSON payloads from outside publishers are ignored and logged by the caller.
    return null
  }
  return isRealtimeBusMessage(parsed) ? parsed : null
}

const createRedisConnection = (config: RedisRealtimeBusConfig): Redis => {
  const explicitEndpoint =
    config.host !== undefined ||
    config.port !== undefined ||
    config.password !== undefined ||
    config.db !== undefined ||
    config.redisOptions?.host !== undefined ||
    config.redisOptions?.port !== undefined

  if (config.url) {
    return new Redis(config.url, { ...config.redisOptions })
  }

  if (!explicitEndpoint && process.env.REDIS_URL) {
    return new Redis(process.env.REDIS_URL, { ...config.redisOptions })
  }

  return new Redis({
    host: config.host ?? process.env.REDIS_HOST ?? '127.0.0.1',
    port:
      config.port ?? (process.env.REDIS_PORT ? Number.parseInt(process.env.REDIS_PORT, 10) : 6379),
    ...(config.password !== undefined
      ? { password: config.password }
      : process.env.REDIS_PASSWORD
        ? { password: process.env.REDIS_PASSWORD }
        : {}),
    ...(config.db !== undefined ? { db: config.db } : {}),
    ...config.redisOptions,
  })
}

/**
 * Creates a Redis pub/sub {@link RealtimeBus} instance.
 *
 * Connections are created lazily on first `publish()` or `subscribe()` so
 * importing or instantiating the provider never opens sockets as a side effect.
 *
 * @param config - Optional channel, Redis connection, or injected clients.
 * @returns A {@link RealtimeBus} backed by Redis pub/sub.
 */
export const createProvider = (config: RedisRealtimeBusConfig = {}): RealtimeBus => {
  const channel = config.channel?.trim() || DEFAULT_CHANNEL
  const handlers = new Set<(message: RealtimeBusMessage) => void>()

  let ownedPublisher: RedisPublisherClient | null = null
  let ownedSubscriber: RedisSubscriberClient | null = null
  let subscribed = false
  let subscribePromise: Promise<void> | null = null
  let listenerAttachedTo: RedisSubscriberClient | null = null
  let closed = false

  const getPublisher = (): RedisPublisherClient => {
    if (config.publisher) return config.publisher
    if (!ownedPublisher) {
      const client = createRedisConnection(config)
      client.on('error', (error: Error) => {
        logger.warn('[api-realtime-bus-redis] publisher connection error', { error })
      })
      ownedPublisher = client
    }
    return ownedPublisher
  }

  const getSubscriber = (): RedisSubscriberClient => {
    if (config.subscriber) return config.subscriber
    if (!ownedSubscriber) {
      const client = createRedisConnection(config)
      client.on('error', (error: Error) => {
        logger.warn('[api-realtime-bus-redis] subscriber connection error', { error })
      })
      ownedSubscriber = client
    }
    return ownedSubscriber
  }

  const onMessage = (incomingChannel: string, raw: string): void => {
    if (closed || incomingChannel !== channel) return
    const parsed = parseBusMessage(raw)
    if (!parsed) {
      logger.warn('[api-realtime-bus-redis] ignoring malformed realtime bus payload', {
        channel: incomingChannel,
      })
      return
    }
    for (const handler of [...handlers]) {
      try {
        handler(parsed)
      } catch (error) {
        logger.warn('[api-realtime-bus-redis] subscriber handler threw', { error })
      }
    }
  }

  const ensureSubscribed = async (): Promise<void> => {
    if (closed || subscribed) return
    if (subscribePromise) return subscribePromise

    subscribePromise = (async () => {
      const subscriber = getSubscriber()
      if (listenerAttachedTo !== subscriber) {
        subscriber.on('message', onMessage)
        listenerAttachedTo = subscriber
      }
      await subscriber.subscribe(channel)
      if (closed || handlers.size === 0) {
        try {
          await subscriber.unsubscribe(channel)
        } catch (_error) {
          // Best-effort cleanup when unsubscribed before SUBSCRIBE resolved.
        }
        return
      }
      subscribed = true
    })().finally(() => {
      subscribePromise = null
    })

    return subscribePromise
  }

  const detachMessageListener = (subscriber: RedisSubscriberClient): void => {
    if (listenerAttachedTo !== subscriber) return
    if (typeof subscriber.off === 'function') {
      subscriber.off('message', onMessage)
    } else if (typeof subscriber.removeListener === 'function') {
      subscriber.removeListener('message', onMessage)
    }
    listenerAttachedTo = null
  }

  return {
    async publish(message: RealtimeBusMessage): Promise<void> {
      if (closed) {
        throw new Error('Redis realtime bus is closed')
      }
      await getPublisher().publish(channel, JSON.stringify(message))
    },

    async subscribe(handler: (message: RealtimeBusMessage) => void): Promise<() => void> {
      if (closed) {
        throw new Error('Redis realtime bus is closed')
      }
      handlers.add(handler)
      try {
        await ensureSubscribed()
      } catch (error) {
        handlers.delete(handler)
        throw error
      }
      let unsubscribed = false
      return () => {
        if (unsubscribed) return
        unsubscribed = true
        handlers.delete(handler)
        if (handlers.size === 0 && subscribed) {
          subscribed = false
          const subscriber = config.subscriber ?? ownedSubscriber
          if (subscriber) {
            detachMessageListener(subscriber)
            void subscriber.unsubscribe(channel).catch((error: unknown) => {
              logger.warn('[api-realtime-bus-redis] failed to unsubscribe channel', {
                channel,
                error,
              })
            })
          }
        }
      }
    },

    async close(): Promise<void> {
      if (closed) return
      closed = true
      handlers.clear()
      const activeSub = config.subscriber ?? ownedSubscriber
      if (activeSub) {
        detachMessageListener(activeSub)
        if (subscribed) {
          subscribed = false
          try {
            await activeSub.unsubscribe(channel)
          } catch (_error) {
            // Connection may already be closed during shutdown.
          }
        }
      }
      const quitPromises: Promise<unknown>[] = []
      if (ownedSubscriber) {
        const sub = ownedSubscriber
        ownedSubscriber = null
        quitPromises.push(
          sub.quit().catch((_error: unknown) => {
            // Best-effort shutdown for owned subscriber connection.
          }),
        )
      }
      if (ownedPublisher) {
        const pub = ownedPublisher
        ownedPublisher = null
        quitPromises.push(
          pub.quit().catch((_error: unknown) => {
            // Best-effort shutdown for owned publisher connection.
          }),
        )
      }
      await Promise.all(quitPromises)
    },
  }
}

/**
 * Default lazy Redis realtime bus singleton (reads `REDIS_URL` or
 * `REDIS_HOST`/`REDIS_PORT`/`REDIS_PASSWORD` on first use).
 */
export const provider: RealtimeBus = createProvider()
