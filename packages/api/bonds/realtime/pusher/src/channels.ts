/**
 * Pusher channel naming: the one mapping between molecule rooms / clients and
 * Pusher channel names. The server (this bond) and every client must apply the
 * SAME mapping, so it is a pair of pure functions with no configuration
 * beyond the channel type.
 *
 * - A room named `R` is the channel `private-room-<encoded R>` (or
 *   `presence-room-<encoded R>`).
 * - A client (its Pusher `socket_id`) owns the channel
 *   `private-client-<socket_id>`; `sendTo()` and managed rooms publish there.
 *
 * Room names are encoded because Pusher only allows `A-Z a-z 0-9 _ - = @ , . ;`
 * in a channel name, while molecule room names routinely contain `:`
 * (`channel:<uuid>`). Each UTF-8 byte outside `A-Z a-z 0-9 _ - @ , . ;`
 * (so `=` itself too) becomes `=` followed by its two UPPERCASE hex digits:
 * `channel:general` → `channel=3Ageneral`.
 *
 * @module
 */

import type { PusherChannelTarget, PusherChannelType } from './types.js'

/** Pusher's limit on the length of a channel name, prefix included. */
export const PUSHER_MAX_CHANNEL_NAME_LENGTH = 164

/** Channel-name prefix of a room, per channel type. */
const ROOM_PREFIXES: Record<PusherChannelType, string> = {
  private: 'private-room-',
  presence: 'presence-room-',
}

/** Channel-name prefix of a client's own channel. */
const CLIENT_PREFIX = 'private-client-'

/** A Pusher socket id: two runs of digits joined by a dot (`1234.5678`). */
const SOCKET_ID_PATTERN = /^\d+\.\d+$/

/** A character an encoded room name carries unescaped. */
const UNESCAPED_CHAR_PATTERN = /^[A-Za-z0-9_\-@,.;]$/

/** A whole encoded room name: unescaped characters and `=HH` escapes only. */
const ENCODED_ROOM_PATTERN = /^(?:[A-Za-z0-9_\-@,.;]|=[0-9A-F]{2})+$/

/**
 * Whether a value is a Pusher socket id (`<digits>.<digits>`), the identifier
 * this bond uses as the molecule `clientId`.
 *
 * @param value - The candidate client id.
 * @returns `true` for a well-formed socket id.
 */
export const isSocketId = (value: unknown): value is string =>
  typeof value === 'string' && SOCKET_ID_PATTERN.test(value)

/**
 * Escapes a room name into Pusher's channel-name alphabet.
 *
 * @param room - The room name.
 * @returns The encoded name.
 */
const encodeRoom = (room: string): string => {
  let encoded = ''
  for (const byte of Buffer.from(room, 'utf8')) {
    const char = String.fromCharCode(byte)
    encoded += UNESCAPED_CHAR_PATTERN.test(char)
      ? char
      : `=${byte.toString(16).toUpperCase().padStart(2, '0')}`
  }
  return encoded
}

/**
 * Reverses {@link encodeRoom}. Only the exact output of `encodeRoom` decodes:
 * an alias such as `=41` for `A`, or bytes that are not UTF-8, is rejected, so
 * two different channel names never mean the same room.
 *
 * @param encoded - The encoded room name.
 * @returns The room name, or `undefined` when the text is not a canonical encoding.
 */
const decodeRoom = (encoded: string): string | undefined => {
  if (!ENCODED_ROOM_PATTERN.test(encoded)) return undefined
  const bytes: number[] = []
  for (let index = 0; index < encoded.length; index += 1) {
    if (encoded[index] === '=') {
      bytes.push(Number.parseInt(encoded.slice(index + 1, index + 3), 16))
      index += 2
    } else {
      bytes.push(encoded.charCodeAt(index))
    }
  }
  const room = Buffer.from(bytes).toString('utf8')
  return encodeRoom(room) === encoded ? room : undefined
}

/**
 * Returns the Pusher channel a room's events are published on. Clients
 * subscribe to this exact name to join the room.
 *
 * @param room - The room name (any non-empty string, e.g. `channel:<uuid>`).
 * @param type - `'private'` (default) or `'presence'`; must match the provider's `channelType`.
 * @returns The channel name, e.g. `private-room-channel=3Ageneral`.
 * @throws {TypeError} When the room name is empty, is not well-formed Unicode, or encodes past Pusher's 164-character limit.
 */
export const roomChannelName = (room: string, type: PusherChannelType = 'private'): string => {
  if (typeof room !== 'string' || room.length === 0) {
    throw new TypeError('A room name must be a non-empty string')
  }
  if (Buffer.from(room, 'utf8').toString('utf8') !== room) {
    throw new TypeError('A room name must be well-formed Unicode (it holds an unpaired surrogate)')
  }
  const channel = `${ROOM_PREFIXES[type]}${encodeRoom(room)}`
  if (channel.length > PUSHER_MAX_CHANNEL_NAME_LENGTH) {
    throw new TypeError(
      `Room name is too long for a Pusher channel: "${channel.slice(0, 40)}…" is ${String(channel.length)} ` +
        `characters and Pusher allows ${String(PUSHER_MAX_CHANNEL_NAME_LENGTH)}. Use a shorter room name.`,
    )
  }
  return channel
}

/**
 * Returns a client's own channel. A client subscribes to it right after
 * connecting; `sendTo()` and managed-room broadcasts are published there.
 *
 * @param clientId - The client's Pusher `socket_id` (e.g. `1234.5678`).
 * @returns The channel name, e.g. `private-client-1234.5678`.
 * @throws {TypeError} When `clientId` is not a Pusher socket id.
 */
export const clientChannelName = (clientId: string): string => {
  if (!isSocketId(clientId)) {
    throw new TypeError(
      `Client id ${JSON.stringify(clientId)} is not a Pusher socket id (expected "<digits>.<digits>", ` +
        'the socket_id the client receives when it connects)',
    )
  }
  return `${CLIENT_PREFIX}${clientId}`
}

/**
 * Reads a Pusher channel name back into what it addresses.
 *
 * @param channelName - A channel name from an authorization request or a webhook.
 * @returns The room or client the channel belongs to, or `undefined` for a channel this bond does not own.
 */
export const parseChannelName = (channelName: string): PusherChannelTarget | undefined => {
  if (typeof channelName !== 'string' || channelName.length > PUSHER_MAX_CHANNEL_NAME_LENGTH) {
    return undefined
  }
  if (channelName.startsWith(CLIENT_PREFIX)) {
    const clientId = channelName.slice(CLIENT_PREFIX.length)
    return isSocketId(clientId) ? { kind: 'client', clientId } : undefined
  }
  for (const type of ['private', 'presence'] as const) {
    const prefix = ROOM_PREFIXES[type]
    if (channelName.startsWith(prefix)) {
      const room = decodeRoom(channelName.slice(prefix.length))
      return room === undefined ? undefined : { kind: 'room', type, room }
    }
  }
  return undefined
}

/**
 * Returns the channel-name prefix shared by every room of a channel type, for
 * listing occupied rooms.
 *
 * @param type - The channel type.
 * @returns The prefix, e.g. `private-room-`.
 */
export const roomChannelPrefix = (type: PusherChannelType): string => ROOM_PREFIXES[type]
