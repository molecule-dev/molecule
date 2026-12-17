/**
 * Strict base64url helpers. `Buffer.from(value, 'base64url')` silently skips
 * characters outside the alphabet; these refuse anything that is not the
 * canonical encoding of some bytes, so two strings that decode to the same
 * bytes are always the same string (after optional `=` padding is dropped).
 *
 * @module
 */

const BASE64URL = /^[A-Za-z0-9_-]*={0,2}$/

/**
 * Encodes bytes as base64url without padding.
 *
 * @param bytes - The bytes to encode.
 * @returns The base64url string.
 */
export const toBase64Url = (bytes: Uint8Array): string =>
  Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64url')

/**
 * Decodes a canonical base64url string (optional `=` padding).
 *
 * @param value - The value to decode; anything but a string yields `undefined`.
 * @returns The decoded bytes, or `undefined` when `value` is not canonical base64url.
 */
export const fromBase64Url = (value: unknown): Buffer | undefined => {
  if (typeof value !== 'string' || !BASE64URL.test(value)) return undefined
  const unpadded = value.replace(/=+$/, '')
  if (unpadded.length % 4 === 1) return undefined
  if (value.length !== unpadded.length && value.length % 4 !== 0) return undefined
  const bytes = Buffer.from(unpadded, 'base64url')
  return bytes.toString('base64url') === unpadded ? bytes : undefined
}
