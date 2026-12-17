/**
 * ZIP archive provider for molecule.dev.
 *
 * A zero-dependency ZIP writer and hardened reader built on `node:zlib` (PKWARE APPNOTE 6.3:
 * STORE and DEFLATE, UTF-8 names, CRC-32). Bond it to `@molecule/api-archive` and use that
 * package's `createArchive()`, `listArchive()` and `extractArchive()`.
 *
 * @see https://pkware.cachefly.net/webdocs/casestudies/APPNOTE.TXT
 *
 * @example
 * ```typescript
 * import { createArchive, extractArchive, setProvider } from '@molecule/api-archive'
 * import { provider } from '@molecule/api-archive-zip'
 *
 * // Bond ZIP once at startup.
 * setProvider(provider)
 *
 * // Write: files are DEFLATE-compressed unless that would not shrink them.
 * const zip = await createArchive(
 *   [
 *     { path: 'report/summary.txt', data: 'All good.', modifiedAt: new Date() },
 *     { path: 'report/chart.png', data: new Uint8Array([0x89, 0x50]), compress: false },
 *     { path: 'report/empty-folder/', data: '' },
 *   ],
 *   { level: 9, comment: 'Monthly report' },
 * )
 *
 * // Read an upload: every limit has a safe default; tighten the ones your route needs.
 * const entries = await extractArchive(zip, { maxEntries: 50, maxEntryUncompressedBytes: 5_000_000 })
 * ```
 * @remarks
 * - **Reading is hardened for hostile uploads.** Before anything is decompressed, every entry
 *   is checked: path (absolute, drive letter, backslash, `..`, NUL/control characters, malformed
 *   Unicode → `unsafe-path`), collisions (case- and Unicode-insensitive, file vs folder →
 *   `duplicate-path`), Unix symlinks, devices and sockets in the external attributes
 *   (`unsafe-entry-type`; a FIFO entry, which is how Info-ZIP records data piped through stdin,
 *   is read as a file), every `ArchiveExtractOptions` limit from the DECLARED sizes, and
 *   agreement between each local header and its central directory header (name, method, sizes,
 *   CRC). Entries whose stored data overlaps another's (the overlapping-file Zip Bomb) are
 *   refused as `corrupt`.
 * - **Decompression is capped, not trusted.** Each DEFLATE entry is inflated off the main thread
 *   with zlib's `maxOutputLength` set to its declared size, so a forged small size cannot make it
 *   allocate more: it fails with `size-mismatch` the moment output passes the declared size. The
 *   output's length, the compressed bytes consumed, and the CRC-32 (`crc-mismatch`) are then
 *   verified. A STORE entry's stored and declared sizes must match. Every extracted `data` is a
 *   Node `Buffer` of its own, never a view into the archive you passed in.
 * - **Not supported** (`unsupported`, 415): encryption, compression methods other than STORE (0)
 *   and DEFLATE (8), split archives. ZIP64 archives are READ (sizes and offsets past 4 GiB, or
 *   65535+ entries, where the limits allow); the writer refuses an archive that would need ZIP64.
 * - **Strict structure.** Bytes after the end record's comment, a central directory whose size
 *   disagrees with its entries, or entry data that runs into the central directory are refused
 *   as `corrupt`, so the archive has one reading. Self-extracting archives (code before the first
 *   entry, offsets not adjusted) are refused the same way.
 * - **Names:** written as UTF-8 with the language encoding flag (bit 11). Read as UTF-8 when the
 *   flag is set (malformed → `corrupt`); otherwise as UTF-8 when valid (what macOS writes), else
 *   IBM code page 437.
 * - **Timestamps:** `modifiedAt` is written both as the MS-DOS date/time (local time, 2-second
 *   resolution, clamped to 1980–2107) and as an Info-ZIP extended timestamp (UTC seconds, when
 *   within 1901–2038); reading prefers the extended timestamp. An entry written without
 *   `modifiedAt` gets the MS-DOS date 1980-01-01 00:00 (the earliest it holds, so other tools
 *   list and extract it sanely) and no extended timestamp, and reads back without one.
 * - Written entries carry Unix modes `0644` (files) and `0755` (folders).
 *
 * @module
 */

export * from './browser-guard.js'
export * from './provider.js'
export { extract, list } from './reader.js'
export { create, DEFAULT_COMPRESSION_LEVEL } from './writer.js'
