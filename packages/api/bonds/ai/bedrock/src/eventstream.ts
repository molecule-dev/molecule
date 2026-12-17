/**
 * A decoder for the AWS EventStream binary framing
 * (`application/vnd.amazon.eventstream`) that ConverseStream answers with,
 * written in plain TypeScript (no AWS SDK).
 *
 * Each message on the wire is:
 *
 * | Bytes | Field                                                |
 * | ----- | ---------------------------------------------------- |
 * | 4     | total length (big-endian uint32, whole message)      |
 * | 4     | headers length (big-endian uint32)                   |
 * | 4     | prelude CRC32 (of the 8 bytes before it)             |
 * | n     | headers (`name length` u8, name, `type` u8, value)   |
 * | m     | payload (JSON for ConverseStream)                    |
 * | 4     | message CRC32 (of every byte before it)              |
 *
 * Messages arrive split and coalesced arbitrarily across network chunks, so
 * the decoder buffers bytes until a whole message is present. Both checksums
 * are verified; the prelude's is checked as soon as 12 bytes are buffered, so
 * a body that is not an event stream fails at once instead of being buffered.
 *
 * @module
 */

import { BedrockEventStreamError } from './errors.js'

/** A decoded header value. Integers up to 32 bits are numbers; 64-bit integers are bigints. */
export type EventStreamHeaderValue = boolean | number | bigint | string | Uint8Array | Date

/** One decoded EventStream message. */
export interface EventStreamMessage {
  /** The message headers by name (`:message-type`, `:event-type`, `:exception-type`, …). */
  headers: Record<string, EventStreamHeaderValue>
  /** The raw payload bytes. */
  payload: Uint8Array
}

/** Total length + headers length + prelude CRC. */
const PRELUDE_LENGTH = 12
/** The trailing message CRC. */
const MESSAGE_CRC_LENGTH = 4
/** A message with no headers and no payload. */
const MIN_MESSAGE_LENGTH = PRELUDE_LENGTH + MESSAGE_CRC_LENGTH
/**
 * A sanity bound far above any frame Bedrock sends; a prelude that passed its
 * checksum yet claims more is refused rather than buffered without limit.
 */
const MAX_MESSAGE_LENGTH = 32 * 1024 * 1024

/** The CRC-32 (IEEE 802.3, reflected, polynomial 0xEDB88320) lookup table. */
const CRC32_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    table[n] = c >>> 0
  }
  return table
})()

/**
 * CRC-32 of a byte range — the checksum EventStream uses for both the prelude
 * and the whole message.
 *
 * @param bytes - The bytes to checksum.
 * @returns The unsigned 32-bit checksum.
 */
function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff
  for (let i = 0; i < bytes.length; i++) {
    crc = CRC32_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8)
  }
  return (crc ^ 0xffffffff) >>> 0
}

const utf8 = new TextDecoder()

/**
 * Format 16 bytes as a lowercase hyphenated UUID.
 *
 * @param bytes - The 16 UUID bytes.
 * @returns The UUID string.
 */
function formatUuid(bytes: Uint8Array): string {
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

/**
 * Decode the header block of one message.
 *
 * @param bytes - The header block alone.
 * @returns The headers by name.
 * @throws {BedrockEventStreamError} When a header runs past the block or has an unknown type.
 */
function decodeHeaders(bytes: Uint8Array): Record<string, EventStreamHeaderValue> {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const headers: Record<string, EventStreamHeaderValue> = {}
  let position = 0

  /** Claim `length` more bytes of the block, refusing a read past its end. */
  const take = (length: number): number => {
    if (position + length > bytes.length) {
      throw new BedrockEventStreamError('EventStream header runs past the header block')
    }
    const start = position
    position += length
    return start
  }

  while (position < bytes.length) {
    const nameLength = view.getUint8(take(1))
    const nameStart = take(nameLength)
    const name = utf8.decode(bytes.subarray(nameStart, nameStart + nameLength))
    const type = view.getUint8(take(1))
    let value: EventStreamHeaderValue
    switch (type) {
      case 0:
        value = true
        break
      case 1:
        value = false
        break
      case 2:
        value = view.getInt8(take(1))
        break
      case 3:
        value = view.getInt16(take(2))
        break
      case 4:
        value = view.getInt32(take(4))
        break
      case 5:
        value = view.getBigInt64(take(8))
        break
      case 6:
      case 7: {
        const length = view.getUint16(take(2))
        const start = take(length)
        const raw = bytes.slice(start, start + length)
        value = type === 6 ? raw : utf8.decode(raw)
        break
      }
      case 8:
        value = new Date(Number(view.getBigInt64(take(8))))
        break
      case 9: {
        const start = take(16)
        value = formatUuid(bytes.subarray(start, start + 16))
        break
      }
      default:
        throw new BedrockEventStreamError(`EventStream header "${name}" has unknown type ${type}`)
    }
    headers[name] = value
  }
  return headers
}

/**
 * Decode one complete message whose prelude was already validated.
 *
 * @param frame - Exactly one message.
 * @param headersLength - The header block length from the prelude.
 * @returns The decoded message.
 * @throws {BedrockEventStreamError} When the message checksum does not match or a header is malformed.
 */
function decodeMessage(frame: Uint8Array, headersLength: number): EventStreamMessage {
  const view = new DataView(frame.buffer, frame.byteOffset, frame.byteLength)
  const expected = view.getUint32(frame.length - MESSAGE_CRC_LENGTH)
  const actual = crc32(frame.subarray(0, frame.length - MESSAGE_CRC_LENGTH))
  if (actual !== expected) {
    throw new BedrockEventStreamError('EventStream message checksum mismatch')
  }
  const headersEnd = PRELUDE_LENGTH + headersLength
  return {
    headers: decodeHeaders(frame.subarray(PRELUDE_LENGTH, headersEnd)),
    payload: frame.slice(headersEnd, frame.length - MESSAGE_CRC_LENGTH),
  }
}

/**
 * Incremental AWS EventStream decoder. Feed it each network chunk with
 * {@link EventStreamDecoder.push}; it returns every message the chunk
 * completed, in order, and keeps a partial message buffered for the next push.
 * When the body ends, {@link EventStreamDecoder.bufferedBytes} above zero means
 * the stream was cut inside a message.
 */
export class EventStreamDecoder {
  /** Bytes received but not yet part of a complete message. */
  private buffer: Uint8Array = new Uint8Array(0)

  /**
   * Add a network chunk and decode every message it completes.
   *
   * @param chunk - The next bytes of the body.
   * @returns The messages completed by this chunk (possibly none).
   * @throws {BedrockEventStreamError} When a checksum, length or header is invalid.
   */
  push(chunk: Uint8Array): EventStreamMessage[] {
    if (chunk.length > 0) {
      if (this.buffer.length === 0) {
        this.buffer = chunk
      } else {
        const joined = new Uint8Array(this.buffer.length + chunk.length)
        joined.set(this.buffer, 0)
        joined.set(chunk, this.buffer.length)
        this.buffer = joined
      }
    }

    const messages: EventStreamMessage[] = []
    let offset = 0
    while (this.buffer.length - offset >= PRELUDE_LENGTH) {
      const view = new DataView(this.buffer.buffer, this.buffer.byteOffset + offset, PRELUDE_LENGTH)
      const totalLength = view.getUint32(0)
      const headersLength = view.getUint32(4)
      if (crc32(this.buffer.subarray(offset, offset + 8)) !== view.getUint32(8)) {
        throw new BedrockEventStreamError('EventStream prelude checksum mismatch')
      }
      if (totalLength < MIN_MESSAGE_LENGTH || totalLength > MAX_MESSAGE_LENGTH) {
        throw new BedrockEventStreamError(`EventStream message length ${totalLength} is invalid`)
      }
      if (headersLength > totalLength - MIN_MESSAGE_LENGTH) {
        throw new BedrockEventStreamError(
          `EventStream headers length ${headersLength} exceeds the message`,
        )
      }
      if (this.buffer.length - offset < totalLength) break
      messages.push(
        decodeMessage(this.buffer.subarray(offset, offset + totalLength), headersLength),
      )
      offset += totalLength
    }
    if (offset > 0) this.buffer = this.buffer.slice(offset)
    return messages
  }

  /**
   * Bytes buffered toward a message that has not finished arriving.
   *
   * @returns The number of buffered bytes; 0 between messages.
   */
  get bufferedBytes(): number {
    return this.buffer.length
  }
}
