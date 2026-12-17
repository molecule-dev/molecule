/**
 * ZIP writer: local file headers, data, central directory and end record, built in memory.
 *
 * @module
 */

import { deflateRaw } from 'node:zlib'

import {
  type ArchiveCreateOptions,
  type ArchiveEntryInput,
  ArchiveError,
  ArchivePathSet,
  normalizeArchivePath,
  quoteArchivePath,
} from '@molecule/api-archive'

import { crc32 } from './crc32.js'
import {
  CENTRAL_DIRECTORY_HEADER_SIGNATURE,
  CENTRAL_DIRECTORY_HEADER_SIZE,
  END_OF_CENTRAL_DIRECTORY_SIGNATURE,
  END_OF_CENTRAL_DIRECTORY_SIZE,
  EXTERNAL_ATTRIBUTES_DIRECTORY,
  EXTERNAL_ATTRIBUTES_FILE,
  FLAG_UTF8,
  LOCAL_FILE_HEADER_SIGNATURE,
  LOCAL_FILE_HEADER_SIZE,
  MAX_UINT16,
  MAX_UINT32,
  METHOD_DEFLATE,
  METHOD_STORE,
  VERSION_MADE_BY,
  VERSION_NEEDED_DEFLATE,
  VERSION_NEEDED_STORE,
} from './format.js'
import { DOS_NO_TIMESTAMP, extendedTimestampField, toDosDateTime } from './time.js'

/** Compression level used when the caller passes none (zlib's default). */
export const DEFAULT_COMPRESSION_LEVEL = 6

/** UTF-8 encoder for names, comments and string data. */
const UTF8 = new TextEncoder()

/** The end record's signature bytes, which a comment may not contain. */
const END_SIGNATURE_BYTES = Buffer.from([0x50, 0x4b, 0x05, 0x06])

/**
 * Compresses with raw DEFLATE (no zlib header), off the main thread.
 *
 * @param data - The bytes to compress.
 * @param level - The zlib compression level (1–9).
 * @returns The compressed bytes.
 */
const deflate = (data: Uint8Array, level: number): Promise<Buffer> =>
  new Promise((resolve, reject) => {
    deflateRaw(data, { level }, (error, result) => {
      if (error) reject(error)
      else resolve(result)
    })
  })

/**
 * Checks the create options and encodes the comment.
 *
 * @param options - The caller's options.
 * @returns The compression level and the encoded comment.
 * @throws {RangeError} For a level outside 0–9, a comment over 65535 bytes, or a comment that
 *   contains the end-of-central-directory signature (readers could mistake it for the record).
 * @throws {TypeError} For a comment that is not a string.
 */
const resolveCreateOptions = (
  options: ArchiveCreateOptions,
): { level: number; comment: Uint8Array } => {
  const level = options.level ?? DEFAULT_COMPRESSION_LEVEL
  if (!Number.isInteger(level) || level < 0 || level > 9) {
    throw new RangeError(`level must be an integer from 0 to 9 (got ${String(level)}).`)
  }
  if (options.comment !== undefined && typeof options.comment !== 'string') {
    throw new TypeError(`comment must be a string (got ${typeof options.comment}).`)
  }
  const comment = UTF8.encode(options.comment ?? '')
  if (comment.length > MAX_UINT16) {
    throw new RangeError(
      `comment must be at most ${MAX_UINT16} bytes of UTF-8 (got ${comment.length}).`,
    )
  }
  if (
    Buffer.from(comment.buffer, comment.byteOffset, comment.byteLength).includes(
      END_SIGNATURE_BYTES,
    )
  ) {
    throw new RangeError('comment must not contain the bytes "PK\\x05\\x06".')
  }
  return { level, comment }
}

/**
 * An entry checked and encoded, ready to be written.
 */
interface PreparedEntry {
  /** Encoded name (with a trailing `/` for a directory). */
  name: Uint8Array
  /** Whether the entry is a directory. */
  isDirectory: boolean
  /** Uncompressed bytes. */
  data: Uint8Array
  /** Modification time, when given. */
  modifiedAt?: Date
  /** Whether to try compressing. */
  compress: boolean
}

/**
 * Checks one input entry and encodes its name and data.
 *
 * @param entry - The caller's entry.
 * @param paths - The archive's paths so far, to refuse collisions.
 * @returns The prepared entry.
 * @throws {TypeError} For a value of the wrong type.
 * @throws {ArchiveError} `unsafe-path`, `duplicate-path` or `invalid-entry`.
 */
const prepareEntry = (entry: ArchiveEntryInput, paths: ArchivePathSet): PreparedEntry => {
  if (typeof entry !== 'object' || entry === null) {
    throw new TypeError('Each archive entry must be an object with a path and data.')
  }
  const rawPath = entry.path
  const path = normalizeArchivePath(rawPath)
  const isDirectory = rawPath.endsWith('/')
  const { data: rawData, modifiedAt, compress } = entry
  if (typeof rawData !== 'string' && !(rawData instanceof Uint8Array)) {
    throw new TypeError(
      `The data of ${quoteArchivePath(rawPath)} must be a string or a Uint8Array.`,
    )
  }
  if (modifiedAt !== undefined && !(modifiedAt instanceof Date)) {
    throw new TypeError(`The modifiedAt of ${quoteArchivePath(rawPath)} must be a Date.`)
  }
  if (compress !== undefined && typeof compress !== 'boolean') {
    throw new TypeError(`The compress flag of ${quoteArchivePath(rawPath)} must be a boolean.`)
  }
  const invalid = (reason: string): ArchiveError =>
    new ArchiveError('invalid-entry', `The archive entry ${quoteArchivePath(rawPath)} ${reason}.`, {
      entryPath: rawPath,
    })
  if (modifiedAt !== undefined && Number.isNaN(modifiedAt.getTime())) {
    throw invalid('has an invalid modification date')
  }
  const data = typeof rawData === 'string' ? UTF8.encode(rawData) : rawData
  if (isDirectory && data.length > 0) {
    throw invalid('ends with "/", which makes it a folder, but has contents')
  }
  if (data.length >= MAX_UINT32) {
    throw new ArchiveError(
      'unsupported',
      `The archive entry ${quoteArchivePath(rawPath)} is 4 GiB or larger, which needs ZIP64; this provider does not write ZIP64.`,
      { entryPath: rawPath },
    )
  }
  const name = UTF8.encode(isDirectory ? `${path}/` : path)
  if (name.length > MAX_UINT16) {
    throw invalid(`has a path longer than ${MAX_UINT16} bytes`)
  }
  paths.add(path, isDirectory)
  return { name, isDirectory, data, modifiedAt, compress: compress ?? true }
}

/**
 * Builds a ZIP archive in memory: every name UTF-8 with the language encoding flag set, every
 * file DEFLATE-compressed unless `compress: false`, level `0`, or compression would not shrink
 * it (then STORE). Directories are written as `name/` entries.
 *
 * @param entries - The entries to write, in order.
 * @param options - Compression level and archive comment.
 * @returns The archive bytes.
 * @throws {TypeError} For an entry or option of the wrong type.
 * @throws {RangeError} For an invalid level or comment.
 * @throws {ArchiveError} `unsafe-path`, `duplicate-path`, `invalid-entry`, or `unsupported`
 *   when the archive would need ZIP64 (65535+ entries, or 4 GiB+ entries or offsets).
 */
export const create = async (
  entries: readonly ArchiveEntryInput[],
  options: ArchiveCreateOptions = {},
): Promise<Uint8Array> => {
  if (!Array.isArray(entries)) throw new TypeError('entries must be an array.')
  const { level, comment } = resolveCreateOptions(options)
  if (entries.length >= MAX_UINT16) {
    throw new ArchiveError(
      'unsupported',
      `An archive of ${entries.length} entries needs ZIP64; this provider writes at most ${MAX_UINT16 - 1}.`,
    )
  }
  const paths = new ArchivePathSet()
  const prepared = entries.map((entry: ArchiveEntryInput) => prepareEntry(entry, paths))

  const parts: Uint8Array[] = []
  const central: Buffer[] = []
  let offset = 0
  for (const entry of prepared) {
    const crc = crc32(entry.data)
    let method = METHOD_STORE
    let payload = entry.data
    if (!entry.isDirectory && entry.compress && level > 0 && entry.data.length > 0) {
      const deflated = await deflate(entry.data, level)
      if (deflated.length < entry.data.length) {
        method = METHOD_DEFLATE
        payload = deflated
      }
    }
    const versionNeeded =
      method === METHOD_DEFLATE || entry.isDirectory ? VERSION_NEEDED_DEFLATE : VERSION_NEEDED_STORE
    const dos = entry.modifiedAt === undefined ? DOS_NO_TIMESTAMP : toDosDateTime(entry.modifiedAt)
    const extra =
      (entry.modifiedAt === undefined ? undefined : extendedTimestampField(entry.modifiedAt)) ??
      Buffer.alloc(0)
    if (offset >= MAX_UINT32) {
      throw new ArchiveError(
        'unsupported',
        'The archive would be 4 GiB or larger, which needs ZIP64; this provider does not write ZIP64.',
      )
    }

    const local = Buffer.alloc(LOCAL_FILE_HEADER_SIZE + entry.name.length + extra.length)
    local.writeUInt32LE(LOCAL_FILE_HEADER_SIGNATURE, 0)
    local.writeUInt16LE(versionNeeded, 4)
    local.writeUInt16LE(FLAG_UTF8, 6)
    local.writeUInt16LE(method, 8)
    local.writeUInt16LE(dos.time, 10)
    local.writeUInt16LE(dos.date, 12)
    local.writeUInt32LE(crc, 14)
    local.writeUInt32LE(payload.length, 18)
    local.writeUInt32LE(entry.data.length, 22)
    local.writeUInt16LE(entry.name.length, 26)
    local.writeUInt16LE(extra.length, 28)
    local.set(entry.name, LOCAL_FILE_HEADER_SIZE)
    local.set(extra, LOCAL_FILE_HEADER_SIZE + entry.name.length)

    const header = Buffer.alloc(CENTRAL_DIRECTORY_HEADER_SIZE + entry.name.length + extra.length)
    header.writeUInt32LE(CENTRAL_DIRECTORY_HEADER_SIGNATURE, 0)
    header.writeUInt16LE(VERSION_MADE_BY, 4)
    header.writeUInt16LE(versionNeeded, 6)
    header.writeUInt16LE(FLAG_UTF8, 8)
    header.writeUInt16LE(method, 10)
    header.writeUInt16LE(dos.time, 12)
    header.writeUInt16LE(dos.date, 14)
    header.writeUInt32LE(crc, 16)
    header.writeUInt32LE(payload.length, 20)
    header.writeUInt32LE(entry.data.length, 24)
    header.writeUInt16LE(entry.name.length, 28)
    header.writeUInt16LE(extra.length, 30)
    header.writeUInt16LE(0, 32) // file comment length
    header.writeUInt16LE(0, 34) // disk number start
    header.writeUInt16LE(0, 36) // internal attributes
    header.writeUInt32LE(
      entry.isDirectory ? EXTERNAL_ATTRIBUTES_DIRECTORY : EXTERNAL_ATTRIBUTES_FILE,
      38,
    )
    header.writeUInt32LE(offset, 42)
    header.set(entry.name, CENTRAL_DIRECTORY_HEADER_SIZE)
    header.set(extra, CENTRAL_DIRECTORY_HEADER_SIZE + entry.name.length)

    parts.push(local, payload)
    central.push(header)
    offset += local.length + payload.length
  }

  const centralSize = central.reduce((sum, header) => sum + header.length, 0)
  if (offset >= MAX_UINT32 || offset + centralSize >= MAX_UINT32) {
    throw new ArchiveError(
      'unsupported',
      'The archive would be 4 GiB or larger, which needs ZIP64; this provider does not write ZIP64.',
    )
  }
  const end = Buffer.alloc(END_OF_CENTRAL_DIRECTORY_SIZE + comment.length)
  end.writeUInt32LE(END_OF_CENTRAL_DIRECTORY_SIGNATURE, 0)
  end.writeUInt16LE(0, 4) // number of this disk
  end.writeUInt16LE(0, 6) // disk where the central directory starts
  end.writeUInt16LE(prepared.length, 8)
  end.writeUInt16LE(prepared.length, 10)
  end.writeUInt32LE(centralSize, 12)
  end.writeUInt32LE(offset, 16)
  end.writeUInt16LE(comment.length, 20)
  end.set(comment, END_OF_CENTRAL_DIRECTORY_SIZE)

  return Buffer.concat([...parts, ...central, end])
}
