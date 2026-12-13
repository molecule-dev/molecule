/**
 * Redis pub/sub cross-instance realtime bus provider for molecule.dev.
 *
 * Implements {@link RealtimeBus} from `@molecule/api-realtime` using dedicated
 * publisher and subscriber `ioredis` connections so multiple API instances
 * share broadcasts, targeted sends, and forced user/client disconnects.
 *
 * @example
 * ```typescript
 * import { setRealtimeBus } from '@molecule/api-realtime'
 * import { createProvider } from '@molecule/api-realtime-bus-redis'
 *
 * setRealtimeBus(createProvider({ url: process.env.REDIS_URL }))
 * ```
 *
 * @remarks
 * - **Explicit config beats ambient env.** Passing `host`/`port`/`url` connects
 *   to that Redis instance even when `REDIS_URL` is set in the environment.
 * - **Dedicated subscriber connection.** Redis forbids normal commands on a
 *   connection in `SUBSCRIBE` mode, so this provider keeps separate publisher
 *   and subscriber connections created lazily on first use.
 * - **Caller-owned clients stay open.** Passing `{ publisher, subscriber }`
 *   leaves their lifecycle untouched on `close()`.
 *
 * @module
 */

export * from './browser-guard.js'
export * from './provider.js'
export * from './types.js'
