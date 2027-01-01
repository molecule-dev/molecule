/**
 * SSE (Server-Sent Events) realtime provider for molecule.dev.
 *
 * Provides a {@link RealtimeProvider} implementation using native Node.js
 * Server-Sent Events for server-to-client push, with HTTP POST for
 * client-to-server messages.
 *
 * @module
 * @example
 * ```typescript
 * import http from 'node:http'
 * import { createProvider } from '@molecule/api-realtime-sse'
 * import { setProvider } from '@molecule/api-realtime'
 *
 * const server = http.createServer()
 * const sseProvider = createProvider({ httpServer: server, path: '/api/realtime' })
 * setProvider(sseProvider)
 * server.listen(3000)
 * ```
 * @remarks
 * ### Behavioral Guarantees
 *
 * - **Authorize resume independently (`onResume` + `onJoinRequest`):** verify the active
 *   session/device inside `onResume` (`auth`/`headers`; never replay from `Last-Event-ID` or
 *   `?lastEventId=` alone). Use stable IDs via `broadcast(room, event, data, { id })`, bound
 *   replay (e.g. 200 frames) with a reset event (`feed:reset`) when too far behind, and
 *   deduplicate replayed/live events by `id` on the client.
 * - **Deferred attachment and empty-room `broadcast()`:** `createProvider()` without `port`
 *   or `httpServer` defers binding until `attachHttpServer(server)` (mount `path` under
 *   `/api/...`). `broadcast()` throws `Room "<id>" does not exist` when empty: persist first
 *   and treat empty-room errors as no-audience.
 * - **Wire protocol and CORS:** `GET {path}?room=...` emits initial `connected` `{ clientId }`;
 *   `POST {path}` requires `clientId` (403 on unjoined `molecule:room-send`). In production
 *   `corsOrigin` defaults to `APP_ORIGIN ?? SITE_ORIGIN` when set (otherwise `'*'` with warning).
 */

export * from './browser-guard.js'
export * from './provider.js'
export * from './types.js'
