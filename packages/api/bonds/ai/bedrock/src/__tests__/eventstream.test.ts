/**
 * Tests for the AWS EventStream decoder.
 *
 * Two fixed vectors were encoded by the AWS SDK's own codec
 * (`@smithy/core` 3.43.2 `EventStreamCodec`); the rest are built by the test
 * helper, which checksums with `node:zlib`, not the bond's CRC table.
 *
 * @module
 */

import { crc32 as zlibCrc32 } from 'node:zlib'

import { describe, expect, it } from 'vitest'

import { BedrockEventStreamError } from '../errors.js'
import { EventStreamDecoder } from '../eventstream.js'
import { concatFrames, encodeFrame, eventFrame } from './helpers.js'

/** An empty message (no headers, no payload), as the AWS SDK encodes it. */
const EMPTY_FRAME = new Uint8Array([0, 0, 0, 16, 0, 0, 0, 0, 5, 194, 72, 235, 125, 152, 200, 255])

/** A ConverseStream throttling exception frame, as the AWS SDK encodes it. */
const SDK_EXCEPTION_FRAME = new Uint8Array(
  Buffer.from(
    'AAAAkAAAAGGOkam3DTptZXNzYWdlLXR5cGUHAAlleGNlcHRpb24POmV4Y2VwdGlvbi10eXBlBwATdGhyb3R0bGlu' +
      'Z0V4Y2VwdGlvbg06Y29udGVudC10eXBlBwAQYXBwbGljYXRpb24vanNvbnsibWVzc2FnZSI6IlRvbyBtYW55IHJl' +
      'cXVlc3RzIn2da2IR',
    'base64',
  ),
)

const decodeText = (bytes: Uint8Array): string => new TextDecoder().decode(bytes)

describe('EventStreamDecoder', () => {
  it('decodes the AWS SDK empty-message vector', () => {
    const messages = new EventStreamDecoder().push(EMPTY_FRAME)
    expect(messages).toHaveLength(1)
    expect(messages[0].headers).toEqual({})
    expect(messages[0].payload).toHaveLength(0)
  })

  it('decodes the AWS SDK exception-frame vector', () => {
    const [message] = new EventStreamDecoder().push(SDK_EXCEPTION_FRAME)
    expect(message.headers).toEqual({
      ':message-type': 'exception',
      ':exception-type': 'throttlingException',
      ':content-type': 'application/json',
    })
    expect(JSON.parse(decodeText(message.payload))).toEqual({ message: 'Too many requests' })
  })

  it('decodes every header type', () => {
    const frame = encodeFrame(
      {
        yes: { type: 'bool', value: true },
        no: { type: 'bool', value: false },
        byte: { type: 'byte', value: -5 },
        short: { type: 'short', value: -300 },
        int: { type: 'integer', value: 123456 },
        long: { type: 'long', value: -9007199254740993n },
        bin: { type: 'binary', value: new Uint8Array([1, 2, 3]) },
        str: { type: 'string', value: 'héllo' },
        ts: { type: 'timestamp', value: new Date('2026-12-17T10:20:30.000Z') },
        id: { type: 'uuid', value: '12345678-9abc-def0-1234-56789abcdef0' },
      },
      'payload',
    )

    const [message] = new EventStreamDecoder().push(frame)
    expect(message.headers).toEqual({
      yes: true,
      no: false,
      byte: -5,
      short: -300,
      int: 123456,
      long: -9007199254740993n,
      bin: new Uint8Array([1, 2, 3]),
      str: 'héllo',
      ts: new Date('2026-12-17T10:20:30.000Z'),
      id: '12345678-9abc-def0-1234-56789abcdef0',
    })
    expect(decodeText(message.payload)).toBe('payload')
  })

  it('reassembles messages split across chunks at every byte', () => {
    const frames = [
      eventFrame('contentBlockDelta', { contentBlockIndex: 0, delta: { text: 'Hi' } }),
      EMPTY_FRAME,
      SDK_EXCEPTION_FRAME,
    ]
    const bytes = concatFrames(frames)
    const decoder = new EventStreamDecoder()
    const messages = []
    for (let i = 0; i < bytes.length; i++) {
      messages.push(...decoder.push(bytes.subarray(i, i + 1)))
      // Everything received, minus the frames already returned, is buffered.
      const returned = frames.slice(0, messages.length).reduce((sum, f) => sum + f.length, 0)
      expect(decoder.bufferedBytes).toBe(i + 1 - returned)
    }

    expect(messages.map((m) => m.headers[':event-type'] ?? m.headers[':exception-type'])).toEqual([
      'contentBlockDelta',
      undefined,
      'throttlingException',
    ])
    expect(JSON.parse(decodeText(messages[0].payload))).toEqual({
      contentBlockIndex: 0,
      delta: { text: 'Hi' },
    })
    expect(decoder.bufferedBytes).toBe(0)
  })

  it('returns several messages coalesced into one chunk, in order', () => {
    const decoder = new EventStreamDecoder()
    const messages = decoder.push(
      concatFrames([
        eventFrame('messageStart', { role: 'assistant' }),
        eventFrame('messageStop', { stopReason: 'end_turn' }),
      ]),
    )
    expect(messages.map((m) => m.headers[':event-type'])).toEqual(['messageStart', 'messageStop'])
  })

  it('keeps a partial message buffered and reports its size', () => {
    const frame = eventFrame('messageStart', { role: 'assistant' })
    const decoder = new EventStreamDecoder()
    expect(decoder.push(frame.subarray(0, 20))).toEqual([])
    expect(decoder.bufferedBytes).toBe(20)
    expect(decoder.push(new Uint8Array(0))).toEqual([])
    expect(decoder.push(frame.subarray(20))).toHaveLength(1)
    expect(decoder.bufferedBytes).toBe(0)
  })

  it('refuses a prelude whose checksum does not match, before buffering the rest', () => {
    const frame = eventFrame('messageStart', { role: 'assistant' })
    const corrupt = frame.slice(0, 12)
    corrupt[3] ^= 0xff // total length changed; prelude CRC no longer matches
    expect(() => new EventStreamDecoder().push(corrupt)).toThrow(BedrockEventStreamError)
    expect(() => new EventStreamDecoder().push(corrupt)).toThrow(/prelude checksum/)
  })

  it('refuses a body that is not an event stream at all', () => {
    const html = new TextEncoder().encode('<html><body>Gateway error</body></html>')
    expect(() => new EventStreamDecoder().push(html)).toThrow(BedrockEventStreamError)
  })

  it('refuses a message whose checksum does not match', () => {
    const frame = eventFrame('contentBlockDelta', { contentBlockIndex: 0, delta: { text: 'Hi' } })
    const corrupt = frame.slice()
    corrupt[corrupt.length - 6] ^= 0x01 // a payload byte
    expect(() => new EventStreamDecoder().push(corrupt)).toThrow(/message checksum mismatch/)
  })

  it('refuses impossible lengths even when the prelude checksum matches', () => {
    expect(() => new EventStreamDecoder().push(prelude(8, 0))).toThrow(
      /message length 8 is invalid/,
    )
    expect(() => new EventStreamDecoder().push(prelude(64 * 1024 * 1024, 0))).toThrow(
      /message length \d+ is invalid/,
    )
    expect(() => new EventStreamDecoder().push(prelude(20, 10))).toThrow(
      /headers length 10 exceeds/,
    )
  })

  it('refuses an unknown header type and a header that runs past its block', () => {
    const unknownType = rawFrame(new Uint8Array([1, 0x61, 42]))
    expect(() => new EventStreamDecoder().push(unknownType)).toThrow(/unknown type 42/)

    const overrun = rawFrame(new Uint8Array([1, 0x61, 7, 0, 9, 0x62]))
    expect(() => new EventStreamDecoder().push(overrun)).toThrow(/runs past the header block/)
  })
})

/**
 * A prelude with the given lengths and a valid checksum (checksummed with `node:zlib`).
 *
 * @param totalLength - The claimed message length.
 * @param headersLength - The claimed header block length.
 * @returns The 12 prelude bytes.
 */
function prelude(totalLength: number, headersLength: number): Uint8Array {
  const bytes = new Uint8Array(12)
  const view = new DataView(bytes.buffer)
  view.setUint32(0, totalLength)
  view.setUint32(4, headersLength)
  view.setUint32(8, zlibCrc32(bytes.subarray(0, 8)))
  return bytes
}

/**
 * Frame raw header-block bytes with valid checksums.
 *
 * @param headerBlock - The header block bytes.
 * @returns The framed message.
 */
function rawFrame(headerBlock: Uint8Array): Uint8Array {
  const total = 12 + headerBlock.length + 4
  const frame = new Uint8Array(total)
  const view = new DataView(frame.buffer)
  view.setUint32(0, total)
  view.setUint32(4, headerBlock.length)
  view.setUint32(8, zlibCrc32(frame.subarray(0, 8)))
  frame.set(headerBlock, 12)
  view.setUint32(total - 4, zlibCrc32(frame.subarray(0, total - 4)))
  return frame
}
