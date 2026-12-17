/**
 * Hardened ZIP reader. Reads the central directory (the authoritative index), validates every
 * entry before anything is decompressed — path (Zip Slip), entry type, collisions, limits
 * (Zip Bomb), local header agreement, overlapping data — then decompresses with the output
 * capped at each entry's declared size and checks every CRC-32.
 *
 * @module
 */

import { inflateRaw } from 'node:zlib'

import {
  type ArchiveEntry,
  type ArchiveEntryInfo,
  ArchiveError,
  type ArchiveExtractOptions,
  ArchiveLimitGuard,
  ArchivePathSet,
  normalizeArchivePath,
  quoteArchivePath,
  resolveArchiveExtractLimits,
} from '@molecule/api-archive'

import { crc32 } from './crc32.js'
import {
  CENTRAL_DIRECTORY_HEADER_SIGNATURE,
  CENTRAL_DIRECTORY_HEADER_SIZE,
  DOS_ATTRIBUTE_DIRECTORY,
  END_OF_CENTRAL_DIRECTORY_SIGNATURE,
  END_OF_CENTRAL_DIRECTORY_SIZE,
  FLAG_DATA_DESCRIPTOR,
  FLAG_ENCRYPTED,
  FLAG_ENCRYPTED_CENTRAL_DIRECTORY,
  FLAG_STRONG_ENCRYPTION,
  LOCAL_FILE_HEADER_SIGNATURE,
  LOCAL_FILE_HEADER_SIZE,
  MAX_UINT16,
  MAX_UINT32,
  METHOD_DEFLATE,
  METHOD_STORE,
  UNIX_TYPE_DIRECTORY,
  UNIX_TYPE_FIFO,
  UNIX_TYPE_FILE,
  UNIX_TYPE_MASK,
  UNIX_TYPE_SYMLINK,
  ZIP64_END_OF_CENTRAL_DIRECTORY_SIGNATURE,
  ZIP64_END_OF_CENTRAL_DIRECTORY_SIZE,
  ZIP64_EXTRA_TAG,
  ZIP64_LOCATOR_SIGNATURE,
  ZIP64_LOCATOR_SIZE,
} from './format.js'
import { decodeEntryName } from './names.js'
import { EXTENDED_TIMESTAMP_TAG, readDosTimestamp, readExtendedTimestamp } from './time.js'

/** Largest high word of a 64-bit field that still gives a safe integer. */
const MAX_SAFE_HIGH_WORD = 0x1fffff

/** Extra-field tags whose value this reader uses; each may appear at most once per entry. */
const INTERPRETED_EXTRA_TAGS: ReadonlySet<number> = new Set([
  ZIP64_EXTRA_TAG,
  EXTENDED_TIMESTAMP_TAG,
])

/**
 * The `corrupt` error.
 *
 * @param detail - What is malformed.
 * @param entryPath - The entry it concerns, when there is one.
 * @returns The error.
 */
const corrupt = (detail: string, entryPath?: string): ArchiveError =>
  new ArchiveError(
    'corrupt',
    `The archive is damaged or not a ZIP file (${detail}). Create it again and retry.`,
    entryPath === undefined ? {} : { entryPath },
  )

/**
 * The `unsupported` error.
 *
 * @param feature - The ZIP feature this reader does not handle.
 * @param entryPath - The entry it concerns, when there is one.
 * @returns The error.
 */
const unsupported = (feature: string, entryPath?: string): ArchiveError =>
  new ArchiveError(
    'unsupported',
    `The archive uses ${feature}, which is not supported. Create a standard ZIP (no password, no split parts) and try again.`,
    entryPath === undefined ? {} : { entryPath },
  )

/**
 * Bounds-checked little-endian reads over a byte range.
 */
class ByteReader {
  /** The bytes read. */
  readonly bytes: Uint8Array
  /** A view over the same bytes. */
  readonly #view: DataView

  /**
   * A reader over `bytes`.
   *
   * @param bytes - The bytes to read.
   */
  constructor(bytes: Uint8Array) {
    this.bytes = bytes
    this.#view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  }

  /**
   * Refuses a range that runs past the end of the bytes.
   *
   * @param offset - Start of the range.
   * @param length - Length of the range.
   * @param what - What the range holds, for the message.
   * @throws {ArchiveError} `corrupt` when the range is out of bounds.
   */
  ensure(offset: number, length: number, what: string): void {
    if (offset < 0 || length < 0 || offset + length > this.bytes.length) {
      throw corrupt(`the ${what} runs past the end of the data`)
    }
  }

  /**
   * Reads an unsigned 16-bit integer.
   *
   * @param offset - Byte offset (already bounds-checked).
   * @returns The value.
   */
  u16(offset: number): number {
    return this.#view.getUint16(offset, true)
  }

  /**
   * Reads an unsigned 32-bit integer.
   *
   * @param offset - Byte offset (already bounds-checked).
   * @returns The value.
   */
  u32(offset: number): number {
    return this.#view.getUint32(offset, true)
  }

  /**
   * Reads an unsigned 64-bit integer that must fit in a safe JavaScript integer.
   *
   * @param offset - Byte offset (already bounds-checked).
   * @param what - What the field holds, for the message.
   * @returns The value.
   * @throws {ArchiveError} `corrupt` when the value is beyond `Number.MAX_SAFE_INTEGER`.
   */
  u64(offset: number, what: string): number {
    const low = this.#view.getUint32(offset, true)
    const high = this.#view.getUint32(offset + 4, true)
    if (high > MAX_SAFE_HIGH_WORD) throw corrupt(`the ${what} is impossibly large`)
    return high * 0x100000000 + low
  }

  /**
   * A copy-free view of a bounds-checked range.
   *
   * @param offset - Start of the range.
   * @param length - Length of the range.
   * @returns The range.
   */
  slice(offset: number, length: number): Uint8Array {
    return this.bytes.subarray(offset, offset + length)
  }
}

/**
 * Where the central directory is, from the end record (and the ZIP64 end record when the end
 * record defers to it).
 */
interface CentralDirectoryLocation {
  /** Entries the central directory declares. */
  entryCount: number
  /** Offset of the first central directory header. */
  offset: number
  /** Size of the central directory in bytes. */
  size: number
  /** Offset of the first byte after the central directory: the record(s) that end it. */
  end: number
}

/**
 * Finds the end of central directory record: the signature whose comment length ends exactly at
 * the end of the data. Trailing bytes after the comment are refused, and so is a second record
 * that also fits (one hidden in the comment), so the archive has exactly one reading — readers
 * that pick different records would see different entries.
 *
 * @param reader - The archive.
 * @returns The record's offset.
 * @throws {ArchiveError} `corrupt` when there is no such record, or more than one.
 */
const findEndRecord = (reader: ByteReader): number => {
  const { length } = reader.bytes
  const lowest = Math.max(0, length - END_OF_CENTRAL_DIRECTORY_SIZE - MAX_UINT16)
  let found = -1
  for (let at = length - END_OF_CENTRAL_DIRECTORY_SIZE; at >= lowest; at -= 1) {
    if (
      reader.u32(at) === END_OF_CENTRAL_DIRECTORY_SIGNATURE &&
      at + END_OF_CENTRAL_DIRECTORY_SIZE + reader.u16(at + 20) === length
    ) {
      if (found !== -1) throw corrupt('it has more than one end of central directory record')
      found = at
    }
  }
  if (found === -1) throw corrupt('no end of central directory record was found')
  return found
}

/**
 * Reads the end record (and the ZIP64 end record it defers to), refuses a declared entry count
 * over the limit before anything else, and checks the central directory fits before the end
 * record.
 *
 * @param reader - The archive.
 * @param guard - The limits, for the declared entry count.
 * @returns The central directory's location.
 * @throws {ArchiveError} `corrupt` for inconsistent records, `unsupported` for split archives,
 *   `too-many-entries` for a declared count over `maxEntries`.
 */
const locateCentralDirectory = (
  reader: ByteReader,
  guard: ArchiveLimitGuard,
): CentralDirectoryLocation => {
  if (reader.bytes.length < END_OF_CENTRAL_DIRECTORY_SIZE) {
    throw corrupt('it is too short to be a ZIP archive')
  }
  const endAt = findEndRecord(reader)
  let disk = reader.u16(endAt + 4)
  let centralDisk = reader.u16(endAt + 6)
  let entriesOnDisk = reader.u16(endAt + 8)
  let entryCount = reader.u16(endAt + 10)
  let size = reader.u32(endAt + 12)
  let offset = reader.u32(endAt + 16)
  let end = endAt

  const defersToZip64 =
    disk === MAX_UINT16 ||
    centralDisk === MAX_UINT16 ||
    entriesOnDisk === MAX_UINT16 ||
    entryCount === MAX_UINT16 ||
    size === MAX_UINT32 ||
    offset === MAX_UINT32
  const locatorAt = endAt - ZIP64_LOCATOR_SIZE
  if (defersToZip64 && locatorAt >= 0 && reader.u32(locatorAt) === ZIP64_LOCATOR_SIGNATURE) {
    const recordDisk = reader.u32(locatorAt + 4)
    const recordAt = reader.u64(locatorAt + 8, 'ZIP64 end record offset')
    const totalDisks = reader.u32(locatorAt + 16)
    if (recordDisk !== 0 || totalDisks > 1) throw unsupported('split (multi-part) archives')
    if (recordAt + ZIP64_END_OF_CENTRAL_DIRECTORY_SIZE > locatorAt) {
      throw corrupt('the ZIP64 end record overlaps its locator')
    }
    reader.ensure(recordAt, ZIP64_END_OF_CENTRAL_DIRECTORY_SIZE, 'ZIP64 end record')
    if (reader.u32(recordAt) !== ZIP64_END_OF_CENTRAL_DIRECTORY_SIGNATURE) {
      throw corrupt('the ZIP64 end record is missing')
    }
    disk = reader.u32(recordAt + 16)
    centralDisk = reader.u32(recordAt + 20)
    entriesOnDisk = reader.u64(recordAt + 24, 'ZIP64 entry count')
    entryCount = reader.u64(recordAt + 32, 'ZIP64 entry count')
    size = reader.u64(recordAt + 40, 'ZIP64 central directory size')
    offset = reader.u64(recordAt + 48, 'ZIP64 central directory offset')
    end = recordAt
  }

  if (disk !== 0 || centralDisk !== 0 || entriesOnDisk !== entryCount) {
    throw unsupported('split (multi-part) archives')
  }
  guard.checkEntryCount(entryCount)
  if (offset + size > end) {
    throw corrupt('the central directory runs past the end record')
  }
  if (entryCount * CENTRAL_DIRECTORY_HEADER_SIZE > size) {
    throw corrupt('the central directory is too small for the entries it declares')
  }
  return { entryCount, offset, size, end: offset + size }
}

/**
 * Splits an extra field into its records by tag. A truncated trailing record is ignored (some
 * tools pad the field); a tag this reader uses that appears twice is refused, so the archive
 * has one reading.
 *
 * @param extra - The raw extra field.
 * @param entryPath - The entry, for messages.
 * @returns The records' data by tag.
 * @throws {ArchiveError} `corrupt` for a repeated interpreted tag.
 */
const readExtraFields = (extra: Uint8Array, entryPath: string): Map<number, Uint8Array> => {
  const fields = new Map<number, Uint8Array>()
  const reader = new ByteReader(extra)
  let at = 0
  while (at + 4 <= extra.length) {
    const tag = reader.u16(at)
    const size = reader.u16(at + 2)
    if (at + 4 + size > extra.length) break
    if (fields.has(tag) && INTERPRETED_EXTRA_TAGS.has(tag)) {
      throw corrupt(`extra field 0x${tag.toString(16).padStart(4, '0')} appears twice`, entryPath)
    }
    if (!fields.has(tag)) fields.set(tag, reader.slice(at + 4, size))
    at += 4 + size
  }
  return fields
}

/**
 * One entry as the central directory declares it, checked.
 */
interface ZipRecord {
  /** Normalized path. */
  path: string
  /** Raw name bytes, compared with the local header's. */
  rawName: Uint8Array
  /** Whether the entry is a directory. */
  isDirectory: boolean
  /** Compression method (`0` or `8`). */
  method: number
  /** Declared CRC-32. */
  crc: number
  /** Declared stored size. */
  compressedSize: number
  /** Declared uncompressed size. */
  size: number
  /** Offset of the local file header. */
  localOffset: number
  /** Modification time, when recorded. */
  modifiedAt?: Date
  /** Offset of the stored data (set once the local header is checked). */
  dataOffset: number
}

/**
 * Reads and checks one central directory header.
 *
 * @param reader - The archive.
 * @param at - The header's offset.
 * @param centralEnd - The first byte after the central directory.
 * @returns The record and the offset of the next header.
 * @throws {ArchiveError} For a malformed, unsafe or unsupported entry.
 */
const readCentralHeader = (
  reader: ByteReader,
  at: number,
  centralEnd: number,
): { record: ZipRecord; next: number } => {
  if (at + CENTRAL_DIRECTORY_HEADER_SIZE > centralEnd) {
    throw corrupt('the central directory ends inside an entry header')
  }
  if (reader.u32(at) !== CENTRAL_DIRECTORY_HEADER_SIGNATURE) {
    throw corrupt('a central directory header has the wrong signature')
  }
  const flags = reader.u16(at + 8)
  const method = reader.u16(at + 10)
  const dosTime = reader.u16(at + 12)
  const dosDate = reader.u16(at + 14)
  const crc = reader.u32(at + 16)
  let compressedSize = reader.u32(at + 20)
  let size = reader.u32(at + 24)
  const nameLength = reader.u16(at + 28)
  const extraLength = reader.u16(at + 30)
  const commentLength = reader.u16(at + 32)
  let diskStart = reader.u16(at + 34)
  const externalAttributes = reader.u32(at + 38)
  let localOffset = reader.u32(at + 42)
  const next = at + CENTRAL_DIRECTORY_HEADER_SIZE + nameLength + extraLength + commentLength
  if (next > centralEnd) throw corrupt('an entry header runs past the central directory')

  const rawName = reader.slice(at + CENTRAL_DIRECTORY_HEADER_SIZE, nameLength)
  const name = decodeEntryName(rawName, flags)
  const path = normalizeArchivePath(name)
  const extra = readExtraFields(
    reader.slice(at + CENTRAL_DIRECTORY_HEADER_SIZE + nameLength, extraLength),
    path,
  )

  if (
    size === MAX_UINT32 ||
    compressedSize === MAX_UINT32 ||
    localOffset === MAX_UINT32 ||
    diskStart === MAX_UINT16
  ) {
    const zip64 = extra.get(ZIP64_EXTRA_TAG)
    if (zip64 === undefined) throw corrupt('the ZIP64 sizes of an entry are missing', path)
    const zip64Reader = new ByteReader(zip64)
    let field = 0
    const next64 = (what: string): number => {
      zip64Reader.ensure(field, 8, `ZIP64 ${what} of ${quoteArchivePath(path)}`)
      const value = zip64Reader.u64(field, `ZIP64 ${what}`)
      field += 8
      return value
    }
    if (size === MAX_UINT32) size = next64('size')
    if (compressedSize === MAX_UINT32) compressedSize = next64('compressed size')
    if (localOffset === MAX_UINT32) localOffset = next64('header offset')
    if (diskStart === MAX_UINT16) {
      zip64Reader.ensure(field, 4, `ZIP64 disk number of ${quoteArchivePath(path)}`)
      diskStart = zip64Reader.u32(field)
    }
  }
  if (diskStart !== 0) throw unsupported('split (multi-part) archives', path)
  if (
    (flags & (FLAG_ENCRYPTED | FLAG_STRONG_ENCRYPTION | FLAG_ENCRYPTED_CENTRAL_DIRECTORY)) !==
    0
  ) {
    throw unsupported('encryption (a password-protected entry)', path)
  }
  if (method !== METHOD_STORE && method !== METHOD_DEFLATE) {
    throw unsupported(`compression method ${method} (only STORE and DEFLATE are read)`, path)
  }

  const unixType = (externalAttributes >>> 16) & UNIX_TYPE_MASK
  if (unixType === UNIX_TYPE_SYMLINK) {
    throw new ArchiveError(
      'unsafe-entry-type',
      `The archive entry ${quoteArchivePath(path)} is a symbolic link, which is not allowed. Replace it with the file it points to and try again.`,
      { entryPath: path },
    )
  }
  if (
    unixType !== 0 &&
    unixType !== UNIX_TYPE_FILE &&
    unixType !== UNIX_TYPE_DIRECTORY &&
    unixType !== UNIX_TYPE_FIFO
  ) {
    throw new ArchiveError(
      'unsafe-entry-type',
      `The archive entry ${quoteArchivePath(path)} is a device or socket, which is not allowed. Remove it and try again.`,
      { entryPath: path },
    )
  }
  const isDirectory =
    name.endsWith('/') ||
    unixType === UNIX_TYPE_DIRECTORY ||
    (externalAttributes & DOS_ATTRIBUTE_DIRECTORY) !== 0
  if (isDirectory && size !== 0) {
    throw corrupt(`the folder entry ${quoteArchivePath(path)} has contents`, path)
  }

  const timestamp = extra.get(EXTENDED_TIMESTAMP_TAG)
  const modifiedAt =
    (timestamp === undefined ? undefined : readExtendedTimestamp(timestamp)) ??
    readDosTimestamp(dosDate, dosTime)
  return {
    record: {
      path,
      rawName,
      isDirectory,
      method,
      crc,
      compressedSize,
      size,
      localOffset,
      ...(modifiedAt === undefined ? {} : { modifiedAt }),
      dataOffset: -1,
    },
    next,
  }
}

/**
 * Checks each entry's local file header against its central directory header, locates its
 * stored data, and refuses entries whose data overlaps another's (the overlapping-entry Zip
 * Bomb) or runs into the central directory.
 *
 * @param reader - The archive.
 * @param records - The central directory's records.
 * @param centralOffset - Offset of the central directory.
 * @throws {ArchiveError} `corrupt` for any disagreement or overlap, `unsupported` for encryption.
 */
const locateData = (reader: ByteReader, records: ZipRecord[], centralOffset: number): void => {
  for (const record of records) {
    const at = record.localOffset
    const what = `local header of ${quoteArchivePath(record.path)}`
    reader.ensure(at, LOCAL_FILE_HEADER_SIZE, what)
    if (reader.u32(at) !== LOCAL_FILE_HEADER_SIGNATURE) {
      throw corrupt(`the ${what} is missing`, record.path)
    }
    const flags = reader.u16(at + 6)
    const method = reader.u16(at + 8)
    const crc = reader.u32(at + 14)
    const compressedSize = reader.u32(at + 18)
    const size = reader.u32(at + 22)
    const nameLength = reader.u16(at + 26)
    const extraLength = reader.u16(at + 28)
    reader.ensure(at + LOCAL_FILE_HEADER_SIZE, nameLength + extraLength, what)
    const localName = reader.slice(at + LOCAL_FILE_HEADER_SIZE, nameLength)
    if (
      localName.length !== record.rawName.length ||
      localName.some((byte, index) => byte !== record.rawName[index])
    ) {
      throw corrupt(`the ${what} names a different file`, record.path)
    }
    if ((flags & (FLAG_ENCRYPTED | FLAG_STRONG_ENCRYPTION)) !== 0) {
      throw unsupported('encryption (a password-protected entry)', record.path)
    }
    if (method !== record.method) {
      throw corrupt(`the ${what} declares a different compression method`, record.path)
    }
    if ((flags & FLAG_DATA_DESCRIPTOR) === 0) {
      if (
        crc !== record.crc ||
        (compressedSize !== MAX_UINT32 && compressedSize !== record.compressedSize) ||
        (size !== MAX_UINT32 && size !== record.size)
      ) {
        throw corrupt(`the ${what} declares a different size or checksum`, record.path)
      }
    }
    const dataOffset = at + LOCAL_FILE_HEADER_SIZE + nameLength + extraLength
    if (dataOffset + record.compressedSize > centralOffset) {
      throw corrupt(
        `the data of ${quoteArchivePath(record.path)} runs into the central directory`,
        record.path,
      )
    }
    record.dataOffset = dataOffset
  }
  const byOffset = [...records].sort((left, right) => left.localOffset - right.localOffset)
  for (let index = 1; index < byOffset.length; index += 1) {
    const previous = byOffset[index - 1]
    if (byOffset[index].localOffset < previous.dataOffset + previous.compressedSize) {
      throw corrupt(
        `the entries ${quoteArchivePath(previous.path)} and ${quoteArchivePath(byOffset[index].path)} share stored data`,
        byOffset[index].path,
      )
    }
  }
}

/**
 * Parses and validates an archive without decompressing it.
 *
 * @param archive - The archive bytes.
 * @param options - The caller's limits.
 * @returns The checked records, in central directory order.
 * @throws {TypeError} When `archive` is not a `Uint8Array`.
 * @throws {RangeError} For an invalid limit.
 * @throws {ArchiveError} For any unsafe, malformed, unsupported or over-limit archive.
 */
const readArchive = (
  archive: Uint8Array,
  options: ArchiveExtractOptions | undefined,
): ZipRecord[] => {
  if (!(archive instanceof Uint8Array)) {
    throw new TypeError('archive must be a Uint8Array (a Buffer is one).')
  }
  const guard = new ArchiveLimitGuard(resolveArchiveExtractLimits(options))
  const reader = new ByteReader(archive)
  const central = locateCentralDirectory(reader, guard)

  const paths = new ArchivePathSet()
  const records: ZipRecord[] = []
  let at = central.offset
  for (let index = 0; index < central.entryCount; index += 1) {
    const { record, next } = readCentralHeader(reader, at, central.end)
    paths.add(record.path, record.isDirectory)
    guard.addEntry(record)
    records.push(record)
    at = next
  }
  if (at !== central.end) {
    throw corrupt('the central directory holds more data than its entries')
  }
  locateData(reader, records, central.offset)
  return records
}

/**
 * The public description of a record.
 *
 * @param record - The checked record.
 * @returns The entry without its contents.
 */
const toInfo = (record: ZipRecord): ArchiveEntryInfo => ({
  path: record.path,
  size: record.size,
  compressedSize: record.compressedSize,
  ...(record.modifiedAt === undefined ? {} : { modifiedAt: record.modifiedAt }),
  isDirectory: record.isDirectory,
})

/**
 * What `inflateRaw` passes its callback with `info: true`.
 */
interface InflateResult {
  /** The decompressed bytes. */
  buffer: Buffer
  /** The zlib engine, whose `bytesWritten` counts the input bytes it consumed. */
  engine: { bytesWritten: number }
}

/**
 * Whether a callback value is the `info: true` result.
 *
 * @param value - What `inflateRaw` passed.
 * @returns `true` when it has the decompressed buffer and the engine's byte count.
 */
const isInflateResult = (value: unknown): value is InflateResult =>
  typeof value === 'object' &&
  value !== null &&
  'buffer' in value &&
  Buffer.isBuffer(value.buffer) &&
  'engine' in value &&
  typeof value.engine === 'object' &&
  value.engine !== null &&
  'bytesWritten' in value.engine &&
  typeof value.engine.bytesWritten === 'number'

/**
 * Decompresses raw DEFLATE off the main thread, refusing to produce more than
 * `maxOutputLength` bytes, and reports how much input the stream used.
 *
 * @param input - The stored data.
 * @param maxOutputLength - The most bytes to produce.
 * @returns The decompressed bytes and the engine.
 */
const inflate = (input: Uint8Array, maxOutputLength: number): Promise<InflateResult> =>
  new Promise((resolve, reject) => {
    inflateRaw(input, { info: true, maxOutputLength }, (error, result: unknown) => {
      if (error) reject(error)
      else if (isInflateResult(result)) resolve(result)
      else reject(new Error('node:zlib inflateRaw did not return its info result.'))
    })
  })

/**
 * Whether an error is zlib refusing to exceed `maxOutputLength`.
 *
 * @param error - The rejection.
 * @returns `true` for `ERR_BUFFER_TOO_LARGE`.
 */
const isOutputCapError = (error: unknown): boolean =>
  error instanceof RangeError && 'code' in error && error.code === 'ERR_BUFFER_TOO_LARGE'

/**
 * The bytes of one file entry: copied when stored, decompressed (capped at the declared size)
 * when deflated.
 *
 * @param record - The checked record.
 * @param stored - Its stored data.
 * @returns The uncompressed bytes, exactly `record.size` long.
 * @throws {ArchiveError} `size-mismatch` or `corrupt`.
 */
const readContents = async (record: ZipRecord, stored: Uint8Array): Promise<Uint8Array> => {
  const quoted = quoteArchivePath(record.path)
  const mismatch = (actual: string, cause?: unknown): ArchiveError =>
    new ArchiveError(
      'size-mismatch',
      `${quoted} decompresses to ${actual} than the ${record.size} bytes it declares. The archive is damaged or was tampered with; create it again and retry.`,
      { entryPath: record.path, cause },
    )
  if (record.method === METHOD_STORE) {
    if (record.compressedSize !== record.size) {
      throw mismatch(record.compressedSize > record.size ? 'more' : 'fewer')
    }
    // A copy: Buffer#slice would return a view, and the entry must not alias the archive.
    return Buffer.from(stored)
  }
  if (record.size === 0 && record.compressedSize === 0) return Buffer.alloc(0)
  let result: InflateResult
  try {
    result = await inflate(stored, Math.max(1, record.size))
  } catch (error) {
    if (isOutputCapError(error)) throw mismatch('more', error)
    throw new ArchiveError(
      'corrupt',
      `${quoted} could not be decompressed. The archive is damaged; create it again and retry.`,
      { entryPath: record.path, cause: error },
    )
  }
  if (result.buffer.length !== record.size) {
    throw mismatch(result.buffer.length > record.size ? 'more' : 'fewer')
  }
  if (result.engine.bytesWritten !== record.compressedSize) {
    throw corrupt(`${quoted} has extra bytes after its compressed data`, record.path)
  }
  return result.buffer
}

/**
 * Lists a ZIP archive's entries without decompressing them, after every structural, path,
 * entry-type and limit check.
 *
 * @param archive - The archive bytes.
 * @param options - Limits for an untrusted archive.
 * @returns The entries, in central directory order, without their contents.
 * @throws {TypeError} When `archive` is not a `Uint8Array`.
 * @throws {RangeError} For an invalid limit.
 * @throws {ArchiveError} For an unsafe, malformed, unsupported or over-limit archive.
 */
export const list = async (
  archive: Uint8Array,
  options?: ArchiveExtractOptions,
): Promise<ArchiveEntryInfo[]> => readArchive(archive, options).map(toInfo)

/**
 * Extracts a ZIP archive into memory: every check `list()` makes, then each entry decompressed
 * with its output capped at the declared size, its actual size compared, and its CRC-32
 * verified.
 *
 * @param archive - The archive bytes.
 * @param options - Limits for an untrusted archive.
 * @returns The entries, in central directory order, with their contents.
 * @throws {TypeError} When `archive` is not a `Uint8Array`.
 * @throws {RangeError} For an invalid limit.
 * @throws {ArchiveError} For an unsafe, malformed, unsupported, over-limit or corrupt archive,
 *   including `size-mismatch` and `crc-mismatch`.
 */
export const extract = async (
  archive: Uint8Array,
  options?: ArchiveExtractOptions,
): Promise<ArchiveEntry[]> => {
  const records = readArchive(archive, options)
  const entries: ArchiveEntry[] = []
  for (const record of records) {
    if (record.isDirectory) {
      entries.push({ ...toInfo(record), data: Buffer.alloc(0) })
      continue
    }
    const stored = archive.subarray(record.dataOffset, record.dataOffset + record.compressedSize)
    const data = await readContents(record, stored)
    if (crc32(data) !== record.crc) {
      throw new ArchiveError(
        'crc-mismatch',
        `${quoteArchivePath(record.path)} failed its CRC-32 check. The archive is damaged or was tampered with; create it again and retry.`,
        { entryPath: record.path },
      )
    }
    entries.push({ ...toInfo(record), data })
  }
  return entries
}
