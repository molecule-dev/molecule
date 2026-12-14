/**
 * PostgreSQL `LISTEN`/`NOTIFY` cross-instance realtime bus provider.
 *
 * Implements {@link RealtimeBus} from `@molecule/api-realtime` using a
 * dedicated PostgreSQL `LISTEN` connection with automatic reconnect/re-listen
 * and parameterized `pg_notify($1, $2)` publishing.
 *
 * @module
 */

import pg from 'pg'

import { getLogger } from '@molecule/api-bond'
import type { RealtimeBus, RealtimeBusMessage } from '@molecule/api-realtime'

import { deriveRealtimeSsl } from './ssl.js'
import type {
  PostgresListenClient,
  PostgresNotification,
  PostgresQueryRunner,
  PostgresRealtimeBusConfig,
} from './types.js'

const logger = getLogger()

/** Default PostgreSQL `LISTEN`/`NOTIFY` channel name. */
export const DEFAULT_CHANNEL = 'molecule_realtime'

/** PostgreSQL's hard `NOTIFY` payload limit in UTF-8 bytes. */
export const POSTGRES_NOTIFY_MAX_BYTES = 8_000

const VALID_CHANNEL_RE = /^[a-zA-Z_][a-zA-Z0-9_]{0,62}$/

const VALID_MESSAGE_TYPES = new Set<RealtimeBusMessage['type']>([
  'broadcast',
  'sendTo',
  'disconnect',
  'disconnectUser',
])

/**
 * Validates that a PostgreSQL `LISTEN`/`NOTIFY` channel name is a safe
 * unquoted SQL identifier (`[a-zA-Z_][a-zA-Z0-9_]{0,62}`).
 *
 * @param channel - Candidate channel identifier.
 * @returns The validated channel name.
 * @throws {Error} When `channel` contains invalid characters or exceeds 63 bytes.
 */
export const validateChannelName = (channel: string): string => {
  if (!VALID_CHANNEL_RE.test(channel)) {
    throw new Error(
      `Invalid PostgreSQL realtime bus channel "${channel}": must match ${VALID_CHANNEL_RE.source}`,
    )
  }
  return channel
}

const isRealtimeBusMessage = (value: unknown): value is RealtimeBusMessage => {
  if (!value || typeof value !== 'object') return false
  const candidate = value as { type?: unknown }
  return (
    typeof candidate.type === 'string' &&
    VALID_MESSAGE_TYPES.has(candidate.type as RealtimeBusMessage['type'])
  )
}

const parseBusMessage = (payload: string | undefined): RealtimeBusMessage | null => {
  if (!payload) return null
  let parsed: unknown
  try {
    parsed = JSON.parse(payload)
  } catch (_error) {
    // Malformed JSON notifications from outside publishers are ignored and logged by the caller.
    return null
  }
  return isRealtimeBusMessage(parsed) ? parsed : null
}

/**
 * Creates a PostgreSQL `LISTEN`/`NOTIFY` {@link RealtimeBus} instance.
 *
 * Connections are created lazily on first `publish()` or `subscribe()` so
 * importing or instantiating the provider never opens sockets as a side effect.
 *
 * @param config - Optional channel, connection, pool, and reconnect settings.
 * @returns A {@link RealtimeBus} backed by PostgreSQL `LISTEN`/`NOTIFY`.
 */
export const createProvider = (config: PostgresRealtimeBusConfig = {}): RealtimeBus => {
  const channel = validateChannelName(config.channel ?? DEFAULT_CHANNEL)
  const baseDelayMs = Math.max(10, config.reconnectDelayMs ?? 500)
  const maxDelayMs = Math.max(baseDelayMs, config.maxReconnectDelayMs ?? 30_000)
  const maxPayloadBytes = Math.max(1, config.maxPayloadBytes ?? POSTGRES_NOTIFY_MAX_BYTES)

  const handlers = new Set<(message: RealtimeBusMessage) => void>()
  let ownedPool: pg.Pool | null = null
  let listenClient: PostgresListenClient | null = null
  let connectPromise: Promise<void> | null = null
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null
  let reconnectAttempt = 0
  let hasListenedOnce = false
  let closed = false

  const resolveClientConfig = (): pg.ClientConfig => {
    const base: pg.ClientConfig = { ...config.clientConfig }
    if (config.connectionString !== undefined) {
      base.connectionString = config.connectionString
    } else if (base.connectionString === undefined && !base.host && process.env.DATABASE_URL) {
      base.connectionString = process.env.DATABASE_URL
    }
    if (
      base.ssl === undefined &&
      typeof base.connectionString === 'string' &&
      base.connectionString
    ) {
      base.ssl = deriveRealtimeSsl(base.connectionString)
    }
    return base
  }

  const getPublishRunner = (): PostgresQueryRunner => {
    if (config.pool) return config.pool
    if (!ownedPool) {
      ownedPool = new pg.Pool({
        ...resolveClientConfig(),
        max: 2,
        ...config.poolConfig,
      })
      ownedPool.on('error', (error: Error) => {
        logger.warn('[api-realtime-bus-postgresql] publish pool error', { error })
      })
    }
    return ownedPool
  }

  const createListenClient = (): PostgresListenClient => {
    if (config.clientFactory) return config.clientFactory()
    return new pg.Client(resolveClientConfig())
  }

  const dispatchNotification = (msg: PostgresNotification): void => {
    if (closed || msg.channel !== channel) return
    const parsed = parseBusMessage(msg.payload)
    if (!parsed) {
      logger.warn('[api-realtime-bus-postgresql] ignoring malformed realtime bus payload', {
        channel: msg.channel,
      })
      return
    }
    for (const handler of [...handlers]) {
      try {
        handler(parsed)
      } catch (error) {
        logger.warn('[api-realtime-bus-postgresql] subscriber handler threw', { error })
      }
    }
  }

  const teardownListenClient = async (): Promise<void> => {
    const client = listenClient
    listenClient = null
    if (!client) return
    try {
      client.removeAllListeners?.('notification')
      client.removeAllListeners?.('error')
      client.removeAllListeners?.('end')
    } catch (_error) {
      // Teardown is best-effort for custom/fake clients without EventEmitter cleanup.
    }
    try {
      await client.end()
    } catch (_error) {
      // Ignore already-closed connections during teardown.
    }
  }

  const scheduleReconnect = (): void => {
    if (closed || handlers.size === 0 || reconnectTimer) return
    const delay = Math.min(maxDelayMs, baseDelayMs * 2 ** reconnectAttempt)
    reconnectAttempt += 1
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null
      if (closed || handlers.size === 0) return
      void ensureListening().catch((error: unknown) => {
        logger.warn('[api-realtime-bus-postgresql] reconnect attempt failed', {
          channel,
          attempt: reconnectAttempt,
          error,
        })
        scheduleReconnect()
      })
    }, delay)
    if (typeof reconnectTimer.unref === 'function') {
      reconnectTimer.unref()
    }
  }

  const ensureListening = async (): Promise<void> => {
    if (closed || listenClient) return
    if (connectPromise) return connectPromise

    connectPromise = (async () => {
      const client = createListenClient()
      const handleDrop = (reason: string, error?: Error): void => {
        if (listenClient !== client) return
        listenClient = null
        try {
          client.removeAllListeners?.('notification')
          client.removeAllListeners?.('error')
          client.removeAllListeners?.('end')
        } catch (_removeError) {
          // Best-effort listener cleanup on dropped clients.
        }
        void Promise.resolve(client.end()).catch((_endError) => {
          // Ignore teardown errors on an already-dropped LISTEN socket.
        })
        if (!closed && handlers.size > 0) {
          logger.warn(`[api-realtime-bus-postgresql] LISTEN connection ${reason}; reconnecting`, {
            channel,
            ...(error ? { error } : {}),
          })
          scheduleReconnect()
        }
      }

      client.on('notification', dispatchNotification)
      client.on('error', (error: Error) => handleDrop('errored', error))
      client.on('end', () => handleDrop('ended'))

      try {
        await client.connect()
        await client.query(`LISTEN ${channel}`)
        if (closed || handlers.size === 0) {
          try {
            await client.end()
          } catch (_error) {
            // Connection closed before LISTEN completed; safe to ignore during teardown.
          }
          return
        }
        listenClient = client
        reconnectAttempt = 0
        const reconnected = hasListenedOnce
        hasListenedOnce = true
        if (config.onListening) {
          try {
            await config.onListening({ channel, reconnected })
          } catch (hookError) {
            logger.warn('[api-realtime-bus-postgresql] onListening callback threw', {
              channel,
              reconnected,
              error: hookError,
            })
          }
        }
      } catch (error) {
        try {
          client.removeAllListeners?.('notification')
          client.removeAllListeners?.('error')
          client.removeAllListeners?.('end')
        } catch (_removeError) {
          // Best-effort listener cleanup on failed initial connect.
        }
        try {
          await client.end()
        } catch (_endError) {
          // Preserve the original connect/LISTEN error rather than masking it with close noise.
        }
        throw error
      }
    })().finally(() => {
      connectPromise = null
    })

    return connectPromise
  }

  return {
    async publish(message: RealtimeBusMessage): Promise<void> {
      if (closed) {
        throw new Error('PostgreSQL realtime bus is closed')
      }
      const serialized = JSON.stringify(message)
      const bytes = Buffer.byteLength(serialized, 'utf8')
      if (bytes > maxPayloadBytes) {
        throw new RangeError(
          `PostgreSQL realtime bus payload (${bytes} bytes) exceeds limit of ${maxPayloadBytes} bytes`,
        )
      }
      await getPublishRunner().query('SELECT pg_notify($1, $2)', [channel, serialized])
    },

    async subscribe(handler: (message: RealtimeBusMessage) => void): Promise<() => void> {
      if (closed) {
        throw new Error('PostgreSQL realtime bus is closed')
      }
      handlers.add(handler)
      try {
        await ensureListening()
      } catch (error) {
        if (!config.retryInitialConnect) {
          handlers.delete(handler)
          throw error
        }
        logger.warn(
          '[api-realtime-bus-postgresql] initial LISTEN connect failed; retrying with backoff',
          { channel, error },
        )
        scheduleReconnect()
      }
      let unsubscribed = false
      return () => {
        if (unsubscribed) return
        unsubscribed = true
        handlers.delete(handler)
        if (handlers.size === 0) {
          if (reconnectTimer) {
            clearTimeout(reconnectTimer)
            reconnectTimer = null
          }
          void teardownListenClient()
        }
      }
    },

    async close(): Promise<void> {
      if (closed) return
      closed = true
      handlers.clear()
      if (reconnectTimer) {
        clearTimeout(reconnectTimer)
        reconnectTimer = null
      }
      await teardownListenClient()
      if (ownedPool) {
        const pool = ownedPool
        ownedPool = null
        await pool.end()
      }
    },
  }
}

/**
 * Default lazy PostgreSQL realtime bus singleton (reads `DATABASE_URL` / `PG*`
 * on first use).
 */
export const provider: RealtimeBus = createProvider()
