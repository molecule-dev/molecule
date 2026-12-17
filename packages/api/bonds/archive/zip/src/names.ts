/**
 * Entry-name decoding: UTF-8 when the language encoding flag (bit 11) says so; otherwise ASCII,
 * then UTF-8 when the bytes are valid UTF-8 (what macOS and most modern tools write without
 * setting the flag), then IBM code page 437, the format's original encoding.
 *
 * @module
 */

import { ArchiveError } from '@molecule/api-archive'

import { FLAG_UTF8 } from './format.js'

/**
 * Unicode code points of CP437 bytes `0x80`–`0xFF` (bytes below `0x80` are ASCII; control bytes
 * stay control characters, which path validation then refuses).
 */
const CP437_HIGH = [
  0xc7, 0xfc, 0xe9, 0xe2, 0xe4, 0xe0, 0xe5, 0xe7, 0xea, 0xeb, 0xe8, 0xef, 0xee, 0xec, 0xc4, 0xc5,
  0xc9, 0xe6, 0xc6, 0xf4, 0xf6, 0xf2, 0xfb, 0xf9, 0xff, 0xd6, 0xdc, 0xa2, 0xa3, 0xa5, 0x20a7, 0x192,
  0xe1, 0xed, 0xf3, 0xfa, 0xf1, 0xd1, 0xaa, 0xba, 0xbf, 0x2310, 0xac, 0xbd, 0xbc, 0xa1, 0xab, 0xbb,
  0x2591, 0x2592, 0x2593, 0x2502, 0x2524, 0x2561, 0x2562, 0x2556, 0x2555, 0x2563, 0x2551, 0x2557,
  0x255d, 0x255c, 0x255b, 0x2510, 0x2514, 0x2534, 0x252c, 0x251c, 0x2500, 0x253c, 0x255e, 0x255f,
  0x255a, 0x2554, 0x2569, 0x2566, 0x2560, 0x2550, 0x256c, 0x2567, 0x2568, 0x2564, 0x2565, 0x2559,
  0x2558, 0x2552, 0x2553, 0x256b, 0x256a, 0x2518, 0x250c, 0x2588, 0x2584, 0x258c, 0x2590, 0x2580,
  0x3b1, 0xdf, 0x393, 0x3c0, 0x3a3, 0x3c3, 0xb5, 0x3c4, 0x3a6, 0x398, 0x3a9, 0x3b4, 0x221e, 0x3c6,
  0x3b5, 0x2229, 0x2261, 0xb1, 0x2265, 0x2264, 0x2320, 0x2321, 0xf7, 0x2248, 0xb0, 0x2219, 0xb7,
  0x221a, 0x207f, 0xb2, 0x25a0, 0xa0,
]

/**
 * Strict UTF-8: malformed bytes throw, and a leading byte-order mark is kept as a character, so
 * two names that differ only by one never decode to the same string.
 */
const UTF8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

/**
 * Decodes bytes as IBM code page 437.
 *
 * @param bytes - The raw name bytes.
 * @returns The decoded name.
 */
export const decodeCp437 = (bytes: Uint8Array): string => {
  let result = ''
  for (const byte of bytes) {
    result += String.fromCodePoint(byte < 0x80 ? byte : CP437_HIGH[byte - 0x80])
  }
  return result
}

/**
 * Decodes an entry name (ASCII is valid UTF-8, so it takes the first branch).
 *
 * @param bytes - The raw name bytes from the central directory.
 * @param flags - The entry's general purpose flags.
 * @returns The decoded name.
 * @throws {ArchiveError} `corrupt` when the UTF-8 flag is set but the bytes are not UTF-8.
 */
export const decodeEntryName = (bytes: Uint8Array, flags: number): string => {
  try {
    return UTF8.decode(bytes)
  } catch (error) {
    if ((flags & FLAG_UTF8) !== 0) {
      throw new ArchiveError(
        'corrupt',
        'An entry name in the archive is marked as UTF-8 but is not valid UTF-8. The archive is damaged; create it again and retry.',
        { cause: error },
      )
    }
    return decodeCp437(bytes)
  }
}
