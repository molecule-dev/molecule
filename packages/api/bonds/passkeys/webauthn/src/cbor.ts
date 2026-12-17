/**
 * A minimal, strict CBOR (RFC 8949) decoder for the subset WebAuthn uses:
 * unsigned and negative integers, byte and text strings, arrays, maps and the
 * simple values `false`, `true`, `null` and `undefined`. Everything else —
 * tags, floats, indefinite lengths, integers beyond 2^53, duplicate or
 * non-integer/non-text map keys, nesting deeper than 16 levels — is refused.
 * Every read is bounds-checked against the input.
 *
 * @module
 */

/**
 * A decoded CBOR value.
 */
export type CborValue =
  | number
  | string
  | boolean
  | null
  | undefined
  | Uint8Array
  | CborValue[]
  | Map<number | string, CborValue>

/**
 * A decoded CBOR map.
 */
export type CborMap = Map<number | string, CborValue>

const MAX_DEPTH = 16
const TEXT = new TextDecoder('utf-8', { fatal: true })

interface Cursor {
  readonly bytes: Uint8Array
  offset: number
}

const fail = (message: string): never => {
  throw new Error(`Invalid CBOR: ${message}`)
}

const need = (cursor: Cursor, size: number): void => {
  if (size > cursor.bytes.length - cursor.offset) fail('unexpected end of input')
}

const readArgument = (cursor: Cursor, additional: number): number => {
  if (additional < 24) return additional
  const { bytes } = cursor
  const at = cursor.offset
  let value: number
  if (additional === 24) {
    need(cursor, 1)
    value = bytes[at]
    cursor.offset += 1
  } else if (additional === 25) {
    need(cursor, 2)
    value = bytes[at] * 0x100 + bytes[at + 1]
    cursor.offset += 2
  } else if (additional === 26) {
    need(cursor, 4)
    value = ((bytes[at] * 0x100 + bytes[at + 1]) * 0x100 + bytes[at + 2]) * 0x100 + bytes[at + 3]
    cursor.offset += 4
  } else if (additional === 27) {
    need(cursor, 8)
    const high =
      ((bytes[at] * 0x100 + bytes[at + 1]) * 0x100 + bytes[at + 2]) * 0x100 + bytes[at + 3]
    const low =
      ((bytes[at + 4] * 0x100 + bytes[at + 5]) * 0x100 + bytes[at + 6]) * 0x100 + bytes[at + 7]
    if (high >= 0x200000) fail('integer larger than 2^53')
    value = high * 0x100000000 + low
    cursor.offset += 8
  } else {
    return fail(additional === 31 ? 'indefinite length is not allowed' : 'reserved length')
  }
  return value
}

const decodeItem = (cursor: Cursor, depth: number): CborValue => {
  if (depth > MAX_DEPTH) fail('nesting too deep')
  need(cursor, 1)
  const initial = cursor.bytes[cursor.offset]
  cursor.offset += 1
  const major = initial >> 5
  const additional = initial & 0x1f

  if (major === 7) {
    if (additional === 20) return false
    if (additional === 21) return true
    if (additional === 22) return null
    if (additional === 23) return undefined
    return fail('unsupported simple value or float')
  }
  if (major === 6) return fail('tags are not supported')

  const argument = readArgument(cursor, additional)
  switch (major) {
    case 0:
      return argument
    case 1:
      return -1 - argument
    case 2: {
      need(cursor, argument)
      // Copy into a plain Uint8Array whatever the input type (a Buffer's
      // slice() would be a Buffer view).
      const value = new Uint8Array(cursor.bytes.subarray(cursor.offset, cursor.offset + argument))
      cursor.offset += argument
      return value
    }
    case 3: {
      need(cursor, argument)
      const raw = cursor.bytes.subarray(cursor.offset, cursor.offset + argument)
      cursor.offset += argument
      try {
        return TEXT.decode(raw)
      } catch (_error) {
        return fail('text string is not valid UTF-8')
      }
    }
    case 4: {
      // Every item takes at least one byte: refuse counts the input cannot hold.
      need(cursor, argument)
      const items: CborValue[] = []
      for (let i = 0; i < argument; i += 1) items.push(decodeItem(cursor, depth + 1))
      return items
    }
    default: {
      // major === 5: every entry takes at least two bytes.
      need(cursor, argument * 2)
      const map: CborMap = new Map()
      for (let i = 0; i < argument; i += 1) {
        const key = decodeItem(cursor, depth + 1)
        if (typeof key !== 'number' && typeof key !== 'string') {
          return fail('map key must be an integer or text')
        }
        if (map.has(key)) fail('duplicate map key')
        map.set(key, decodeItem(cursor, depth + 1))
      }
      return map
    }
  }
}

/**
 * Decodes ONE CBOR item that starts at `offset`, leaving any bytes after it.
 * Used where a CBOR item is embedded in a binary structure (the credential
 * public key inside authenticator data).
 *
 * @param bytes - The input.
 * @param offset - Where the item starts.
 * @returns The decoded value and the offset just past it.
 * @throws {Error} If the bytes are not a supported, well-formed CBOR item.
 */
export const decodeCborItem = (
  bytes: Uint8Array,
  offset = 0,
): { value: CborValue; end: number } => {
  const cursor: Cursor = { bytes, offset }
  const value = decodeItem(cursor, 0)
  return { value, end: cursor.offset }
}

/**
 * Decodes a buffer that holds exactly one CBOR item.
 *
 * @param bytes - The input.
 * @returns The decoded value.
 * @throws {Error} If the bytes are not exactly one supported, well-formed CBOR item.
 */
export const decodeCbor = (bytes: Uint8Array): CborValue => {
  const { value, end } = decodeCborItem(bytes, 0)
  if (end !== bytes.length) fail('trailing bytes after the item')
  return value
}

/**
 * Narrows a decoded value to a CBOR map.
 *
 * @param value - A decoded value.
 * @returns `true` when the value is a map.
 */
export const isCborMap = (value: CborValue): value is CborMap => value instanceof Map
