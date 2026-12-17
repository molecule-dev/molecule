/**
 * Tests for the room / client ↔ Pusher channel-name mapping.
 *
 * The server and every client must derive the SAME channel name for a room,
 * and a channel name must never decode to two different rooms, so both
 * directions are pinned to exact strings.
 *
 * @module
 */

import { describe, expect, it } from 'vitest'

import {
  clientChannelName,
  isSocketId,
  parseChannelName,
  PUSHER_MAX_CHANNEL_NAME_LENGTH,
  roomChannelName,
  roomChannelPrefix,
} from '../channels.js'

describe('isSocketId', () => {
  it('accepts <digits>.<digits>', () => {
    expect(isSocketId('1234.5678')).toBe(true)
    expect(isSocketId('0.0')).toBe(true)
  })

  it('rejects anything else', () => {
    for (const value of [
      '',
      '1234',
      '1234.',
      '.5678',
      '12a4.5678',
      '1.2.3',
      ' 1.2',
      'x',
      1.2,
      null,
    ]) {
      expect(isSocketId(value)).toBe(false)
    }
  })
})

describe('roomChannelName', () => {
  it('encodes ":" and keeps the allowed alphabet as-is', () => {
    expect(roomChannelName('channel:general')).toBe('private-room-channel=3Ageneral')
    expect(roomChannelName('Az09_-@,.;')).toBe('private-room-Az09_-@,.;')
  })

  it('defaults to private and honours presence', () => {
    expect(roomChannelName('lobby')).toBe('private-room-lobby')
    expect(roomChannelName('lobby', 'private')).toBe('private-room-lobby')
    expect(roomChannelName('lobby', 'presence')).toBe('presence-room-lobby')
  })

  it('escapes "=" itself, spaces and slashes as uppercase =HH', () => {
    expect(roomChannelName('a=b')).toBe('private-room-a=3Db')
    expect(roomChannelName('a b/c')).toBe('private-room-a=20b=2Fc')
  })

  it('escapes each UTF-8 byte of a non-ASCII name', () => {
    expect(roomChannelName('café')).toBe('private-room-caf=C3=A9')
    expect(roomChannelName('\u{1F389}')).toBe('private-room-=F0=9F=8E=89')
  })

  it('throws for an empty room name', () => {
    expect(() => roomChannelName('')).toThrow(TypeError)
    expect(() => roomChannelName('')).toThrow('non-empty string')
  })

  it('throws for a name holding an unpaired surrogate', () => {
    expect(() => roomChannelName('bad\uD800')).toThrow('well-formed Unicode')
  })

  it("allows exactly Pusher's 164-character limit and no more", () => {
    const prefixLength = 'private-room-'.length
    const longest = 'a'.repeat(PUSHER_MAX_CHANNEL_NAME_LENGTH - prefixLength)
    expect(roomChannelName(longest)).toHaveLength(PUSHER_MAX_CHANNEL_NAME_LENGTH)
    expect(() => roomChannelName(`${longest}a`)).toThrow('too long for a Pusher channel')
  })

  it('counts the encoded length, not the raw length', () => {
    // 55 colons encode to 165 characters on their own.
    expect(() => roomChannelName(':'.repeat(55))).toThrow(TypeError)
  })
})

describe('clientChannelName', () => {
  it('prefixes a socket id', () => {
    expect(clientChannelName('1234.5678')).toBe('private-client-1234.5678')
  })

  it('throws naming the bad id when it is not a socket id', () => {
    expect(() => clientChannelName('user-1')).toThrow(TypeError)
    expect(() => clientChannelName('user-1')).toThrow('"user-1" is not a Pusher socket id')
  })
})

describe('parseChannelName', () => {
  it('reads a client channel', () => {
    expect(parseChannelName('private-client-1234.5678')).toEqual({
      kind: 'client',
      clientId: '1234.5678',
    })
  })

  it('reads private and presence room channels back into the room name', () => {
    expect(parseChannelName('private-room-channel=3Ageneral')).toEqual({
      kind: 'room',
      type: 'private',
      room: 'channel:general',
    })
    expect(parseChannelName('presence-room-caf=C3=A9')).toEqual({
      kind: 'room',
      type: 'presence',
      room: 'café',
    })
  })

  it('round-trips every encoded room name', () => {
    for (const room of ['lobby', 'channel:42', 'a=b', 'x y/z?', 'café', '\u{1F389} party', '=3A']) {
      for (const type of ['private', 'presence'] as const) {
        expect(parseChannelName(roomChannelName(room, type))).toEqual({ kind: 'room', type, room })
      }
    }
  })

  it('rejects aliases so two channel names never mean one room', () => {
    // "=41" is "A", which encodes as "A": not canonical.
    expect(parseChannelName('private-room-=41')).toBeUndefined()
    // Lowercase hex is not what encodeRoom writes.
    expect(parseChannelName('private-room-channel=3ageneral')).toBeUndefined()
  })

  it('rejects bytes that are not UTF-8', () => {
    expect(parseChannelName('private-room-=FF')).toBeUndefined()
  })

  it('rejects malformed escapes and characters outside the alphabet', () => {
    expect(parseChannelName('private-room-a=4')).toBeUndefined()
    expect(parseChannelName('private-room-a:b')).toBeUndefined()
    expect(parseChannelName('private-room-')).toBeUndefined()
  })

  it('rejects a client channel whose suffix is not a socket id', () => {
    expect(parseChannelName('private-client-abc')).toBeUndefined()
    expect(parseChannelName('private-client-')).toBeUndefined()
  })

  it('returns undefined for channels this bond does not own', () => {
    for (const name of [
      'lobby',
      'private-lobby',
      'presence-lobby',
      'private-encrypted-room-x',
      '',
    ]) {
      expect(parseChannelName(name)).toBeUndefined()
    }
  })

  it('returns undefined past the length limit', () => {
    expect(parseChannelName(`private-room-${'a'.repeat(200)}`)).toBeUndefined()
  })
})

describe('roomChannelPrefix', () => {
  it('names the shared prefix of each room type', () => {
    expect(roomChannelPrefix('private')).toBe('private-room-')
    expect(roomChannelPrefix('presence')).toBe('presence-room-')
  })
})
