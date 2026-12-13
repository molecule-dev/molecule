/**
 * Realtime convenience functions that delegate to the bonded provider.
 *
 * @module
 */

import {
  getProvider,
  registerConnection,
  registerDisconnection,
  registerJoinGuard,
  registerMessage,
  registerResumeHandler,
} from './provider.js'
import type {
  ConnectionHandler,
  DisconnectionHandler,
  JoinGuard,
  MessageHandler,
  PresenceInfo,
  RealtimeSendOptions,
  ResumeHandler,
  Room,
  RoomOptions,
} from './types.js'

/**
 * Creates a new room using the bonded realtime provider.
 *
 * @param name - Human-readable room name.
 * @param options - Optional room configuration.
 * @returns The created room.
 * @throws {Error} If no realtime provider has been bonded.
 */
export const createRoom = async (name: string, options?: RoomOptions): Promise<Room> => {
  return getProvider().createRoom(name, options)
}

/**
 * Adds a client to a room using the bonded realtime provider.
 *
 * @param roomId - The room to join.
 * @param clientId - The client joining the room.
 * @returns Resolves when the join operation completes.
 * @throws {Error} If no realtime provider has been bonded.
 */
export const joinRoom = async (roomId: string, clientId: string): Promise<void> => {
  return getProvider().joinRoom(roomId, clientId)
}

/**
 * Removes a client from a room using the bonded realtime provider.
 *
 * @param roomId - The room to leave.
 * @param clientId - The client leaving the room.
 * @returns Resolves when the leave operation completes.
 * @throws {Error} If no realtime provider has been bonded.
 */
export const leaveRoom = async (roomId: string, clientId: string): Promise<void> => {
  return getProvider().leaveRoom(roomId, clientId)
}

/**
 * Sends an event to all clients in a room using the bonded realtime provider.
 *
 * @param roomId - The target room.
 * @param event - The event name.
 * @param data - The event payload.
 * @param options - Optional delivery metadata (e.g. SSE `id`).
 * @returns Resolves when the broadcast completes.
 * @throws {Error} If no realtime provider has been bonded.
 */
export const broadcast = async (
  roomId: string,
  event: string,
  data: unknown,
  options?: RealtimeSendOptions,
): Promise<void> => {
  const provider = getProvider()
  return options !== undefined
    ? provider.broadcast(roomId, event, data, options)
    : provider.broadcast(roomId, event, data)
}

/**
 * Sends an event to a specific client using the bonded realtime provider.
 *
 * @param clientId - The target client.
 * @param event - The event name.
 * @param data - The event payload.
 * @param options - Optional delivery metadata (e.g. SSE `id`).
 * @returns Resolves when the message is delivered to the transport layer.
 * @throws {Error} If no realtime provider has been bonded.
 */
export const sendTo = async (
  clientId: string,
  event: string,
  data: unknown,
  options?: RealtimeSendOptions,
): Promise<void> => {
  const provider = getProvider()
  return options !== undefined
    ? provider.sendTo(clientId, event, data, options)
    : provider.sendTo(clientId, event, data)
}

/**
 * Registers a handler for incoming messages. Buffered + flushed on setProvider
 * if no provider is bonded yet, so it is safe to call before the realtime bond
 * binds at server-creation (e.g. in postBondsSetup).
 *
 * @param handler - The message handler callback.
 */
export const onMessage = (handler: MessageHandler): void => {
  registerMessage(handler)
}

/**
 * Registers a handler for client connections. Buffered + flushed on setProvider
 * if no provider is bonded yet, so it is safe to call before the realtime bond
 * binds at server-creation (e.g. presence handlers in postBondsSetup).
 *
 * @param handler - The connection handler callback.
 */
export const onConnection = (handler: ConnectionHandler): void => {
  registerConnection(handler)
}

/**
 * Registers a handler for client disconnections. Buffered + flushed on
 * setProvider if no provider is bonded yet, so it is safe to call before the
 * realtime bond binds at server-creation (e.g. in postBondsSetup).
 *
 * @param handler - The disconnection handler callback.
 */
export const onDisconnection = (handler: DisconnectionHandler): void => {
  registerDisconnection(handler)
}

/**
 * Registers an authorization guard for the client-initiated room-join
 * protocol (`molecule:join`). Buffered + flushed on setProvider if no
 * provider is bonded yet, so it is safe to call before the realtime bond
 * binds at server-creation (e.g. in postBondsSetup).
 *
 * Guard semantics: no guards registered → every join is allowed; multiple
 * guards → ALL must return `true` (AND); a guard that throws → the join is
 * denied (the bond logs the error). The guard receives the client id, the
 * requested room NAME, and the client's handshake auth payload.
 *
 * @param guard - The join guard callback.
 */
export const onJoinRequest = (guard: JoinGuard): void => {
  registerJoinGuard(guard)
}

/**
 * Registers a handler invoked when a client reconnects with a `Last-Event-ID`
 * header or `lastEventId` query parameter. Buffered + flushed on `setProvider`
 * if no provider is bonded yet.
 *
 * @param handler - The resume/replay handler callback.
 */
export const onResume = (handler: ResumeHandler): void => {
  registerResumeHandler(handler)
}

/**
 * Associates a connected client with an authenticated user ID so
 * {@link disconnectUser} can terminate all of that user's connections.
 *
 * @param clientId - The connected client's identifier.
 * @param userId - The authenticated user's identifier.
 * @throws {Error} If no realtime provider has been bonded.
 */
export const associateUser = (clientId: string, userId: string): void => {
  getProvider().associateUser?.(clientId, userId)
}

/**
 * Force-disconnects a specific client using the bonded realtime provider.
 *
 * @param clientId - The client to disconnect.
 * @param reason - Optional human-readable disconnect reason.
 * @returns Resolves once the client has been disconnected.
 * @throws {Error} If no realtime provider has been bonded.
 */
export const disconnect = async (clientId: string, reason?: string): Promise<void> => {
  const provider = getProvider()
  if (provider.disconnect) {
    return reason !== undefined
      ? provider.disconnect(clientId, reason)
      : provider.disconnect(clientId)
  }
}

/**
 * Force-disconnects all active connections associated with a user using the
 * bonded realtime provider.
 *
 * @param userId - The user whose connections should be closed.
 * @param reason - Optional human-readable disconnect reason.
 * @returns Resolves once every connection for the user has been disconnected.
 * @throws {Error} If no realtime provider has been bonded.
 */
export const disconnectUser = async (userId: string, reason?: string): Promise<void> => {
  const provider = getProvider()
  if (provider.disconnectUser) {
    return reason !== undefined
      ? provider.disconnectUser(userId, reason)
      : provider.disconnectUser(userId)
  }
}

/**
 * Returns presence information for all clients in a room.
 *
 * @param roomId - The room to query.
 * @returns Array of presence info for each connected client.
 * @throws {Error} If no realtime provider has been bonded.
 */
export const getPresence = async (roomId: string): Promise<PresenceInfo[]> => {
  return getProvider().getPresence(roomId)
}

/**
 * Returns all active rooms.
 *
 * @returns Array of active rooms.
 * @throws {Error} If no realtime provider has been bonded.
 */
export const getRooms = async (): Promise<Room[]> => {
  return getProvider().getRooms()
}

/**
 * Shuts down the bonded realtime provider and cleans up resources.
 *
 * @returns Resolves when sockets and timers are torn down.
 * @throws {Error} If no realtime provider has been bonded.
 */
export const close = async (): Promise<void> => {
  return getProvider().close()
}
