/**
 * IEEE 802.3 CRC-32 (polynomial `0xEDB88320`, reflected), the checksum ZIP stores per entry.
 *
 * @module
 */

import * as zlib from 'node:zlib'

/** The 256-entry lookup table for the reflected polynomial. */
const TABLE = ((): Uint32Array => {
  const table = new Uint32Array(256)
  for (let index = 0; index < 256; index += 1) {
    let value = index
    for (let bit = 0; bit < 8; bit += 1) {
      value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1
    }
    table[index] = value >>> 0
  }
  return table
})()

/**
 * CRC-32 in plain JavaScript, for runtimes whose `node:zlib` has no `crc32` (Node before 22.2).
 *
 * @param data - The bytes to checksum.
 * @returns The CRC-32 as an unsigned 32-bit integer.
 */
export const crc32Portable = (data: Uint8Array): number => {
  let crc = 0xffffffff
  for (let index = 0; index < data.length; index += 1) {
    crc = TABLE[(crc ^ data[index]) & 0xff] ^ (crc >>> 8)
  }
  return (crc ^ 0xffffffff) >>> 0
}

/** `node:zlib`'s native CRC-32, when this runtime has it. */
const nativeCrc32 = typeof zlib.crc32 === 'function' ? zlib.crc32 : undefined

/**
 * CRC-32 of `data`: native `zlib.crc32` when available, else {@link crc32Portable}.
 *
 * @param data - The bytes to checksum.
 * @returns The CRC-32 as an unsigned 32-bit integer.
 */
export const crc32 = (data: Uint8Array): number =>
  nativeCrc32 === undefined ? crc32Portable(data) : nativeCrc32(data) >>> 0
