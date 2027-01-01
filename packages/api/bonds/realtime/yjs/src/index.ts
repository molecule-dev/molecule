/**
 * Yjs CRDT realtime provider for molecule.dev.
 *
 * Implements the {@link RealtimeProvider} interface from `@molecule/api-realtime`
 * using Yjs as the conflict-resolution layer. Each room is backed by a
 * `Y.Doc` plus an `Awareness` instance; CRDT updates broadcast on
 * `YJS_UPDATE_EVENT` (`'yjs:update'`) are applied to the room's document and
 * relayed to every other client in the room for conflict-free convergence.
 *
 * Network transport is injected (no direct websocket dependency), so the bond
 * runs over `@molecule/api-realtime-ws`, `socket.io`, or an in-memory bus via
 * `YjsTransport`. Persistence is owned by the caller.
 *
 * @module
 * @example
 * ```typescript
 * import * as Y from 'yjs'
 * import { createProvider, YJS_UPDATE_EVENT } from '@molecule/api-realtime-yjs'
 * import { setProvider } from '@molecule/api-realtime'
 *
 * // Networked apps: bond @molecule/api-realtime-ws via setProvider(...) as the socket transport
 * // and keep createProvider({ transport: { send } }) private to relay frames via sendTo().
 * // Standalone in-process CRDT usage (no network socket):
 * const yjs = createProvider({
 *   transport: { send: (msg) => { void msg } },
 * })
 * setProvider(yjs)
 *
 * const room = await yjs.createRoom('whiteboard-1', { persistent: true })
 * await yjs.joinRoom(room.id, 'alice')
 * const doc = new Y.Doc()
 * doc.getText('body').insert(0, 'hello')
 * yjs.applyInbound({ roomId: room.id, clientId: 'alice', event: YJS_UPDATE_EVENT, data: Y.encodeStateAsUpdate(doc) })
 * ```
 * @remarks
 * ### Behavioral Guarantees
 *
 * - **Standalone vs networked mode:** for networked apps, bond `@molecule/api-realtime-ws` via `setProvider()` for sockets and keep `createProvider({ transport: { send } })` private; bonding yjs alone opens no socket.
 * - **Binary `Uint8Array` payloads:** `'yjs:update'` and `'yjs:awareness'` require `Uint8Array` (others throw without mutating `Y.Doc`). Base64-encode at JSON WebSocket boundaries and cap payload size.
 * - **Seeding via `Y.applyUpdate` before join:** deduplicate concurrent opens, await in-flight close saves, and call `Y.applyUpdate(doc, stored, 'storage')` BEFORE `joinRoom()` so joiners get full state.
 * - **Close-save serialization & `encodeStateAsUpdate`:** on last leave, unmap the room synchronously, capture `Y.encodeStateAsUpdate(doc)` BEFORE `leaveRoom()` destroys the doc, and serialize reopen behind save.
 * - **Auth, revocation & verified awareness:** enforce membership in `onJoinRequest` and on sync; call `leaveRoom()` on revocation to stop relays; overwrite awareness identity server-side with verified user data.
 */

export * from './browser-guard.js'
export * from './provider.js'
export * from './types.js'
