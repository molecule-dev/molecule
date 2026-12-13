/**
 * Type definitions for the Redis pub/sub realtime bus provider.
 *
 * @module
 */

import type { RedisOptions } from 'ioredis'

/**
 * Minimal Redis publisher client interface satisfied by `ioredis`.
 */
export interface RedisPublisherClient {
  publish(channel: string, message: string): Promise<number>
  quit(): Promise<unknown>
  on?(event: 'error', listener: (err: Error) => void): unknown
}

/**
 * Minimal Redis subscriber client interface satisfied by `ioredis`.
 */
export interface RedisSubscriberClient {
  subscribe(channel: string): Promise<unknown>
  unsubscribe(channel: string): Promise<unknown>
  quit(): Promise<unknown>
  on(event: 'message', listener: (channel: string, message: string) => void): unknown
  on(event: 'error', listener: (err: Error) => void): unknown
  off?(event: 'message', listener: (channel: string, message: string) => void): unknown
  removeListener?(event: 'message', listener: (channel: string, message: string) => void): unknown
}

/**
 * Configuration options for `@molecule/api-realtime-bus-redis`.
 */
export interface RedisRealtimeBusConfig {
  /**
   * Redis pub/sub channel name.
   *
   * @defaultValue `'molecule:realtime'`
   */
  channel?: string

  /**
   * Redis connection URL (for example `redis://localhost:6379`). Explicit
   * connection options beat ambient `REDIS_URL`.
   */
  url?: string

  /** Redis host (overrides `REDIS_HOST`). */
  host?: string

  /** Redis port (overrides `REDIS_PORT`). */
  port?: number

  /** Redis password (overrides `REDIS_PASSWORD`). */
  password?: string

  /** Redis database index. */
  db?: number

  /** Additional `ioredis` options forwarded to created connections. */
  redisOptions?: RedisOptions

  /**
   * Caller-supplied publisher client. Caller-supplied clients are never closed
   * by `bus.close()`.
   */
  publisher?: RedisPublisherClient

  /**
   * Caller-supplied dedicated subscriber client. Caller-supplied clients are
   * never closed by `bus.close()`.
   */
  subscriber?: RedisSubscriberClient
}
