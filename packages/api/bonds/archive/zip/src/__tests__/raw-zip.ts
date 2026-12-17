/**
 * Test-only ZIP builder that writes whatever it is told — absolute paths, symlink modes, forged
 * sizes, overlapping entries, ZIP64 records — so the reader's refusals can be tested against
 * the exact bytes an attacker would send. The provider's own writer refuses all of these.
 *
 * @module
 */

import { crc32, deflateRawSync } from 'node:zlib'

/** Unix mode of a regular file with permissions 0644, shifted into the external attributes. */
export const FILE_ATTRIBUTES = 0o100644 * 0x10000

/** Unix mode of a symbolic link with permissions 0777, shifted into the external attributes. */
export const SYMLINK_ATTRIBUTES = 0o120777 * 0x10000

/** A raw entry; every field after `name` overrides what the builder would compute. */
export interface RawEntry {
  /** Name as written (a string is UTF-8 encoded). */
  name: string | Uint8Array
  /** Uncompressed contents. */
  data?: string | Uint8Array
  /** Compression method written in both headers. Default `0` (STORE). */
  method?: number
  /** General purpose flags in both headers. Default `0x0800` (UTF-8). */
  flags?: number
  /** External attributes. Default a regular 0644 file. */
  externalAttributes?: number
  /** Stored bytes. Default the data, deflated when `method` is 8. */
  stored?: Uint8Array
  /** CRC-32 in both headers. Default the data's. */
  crc?: number
  /** Uncompressed size in both headers. Default the data's length. */
  size?: number
  /** Compressed size in both headers. Default the stored length. */
  compressedSize?: number
  /** MS-DOS date in both headers. Default 0. */
  dosDate?: number
  /** MS-DOS time in both headers. Default 0. */
  dosTime?: number
  /** Extra field in the central header. */
  centralExtra?: Uint8Array
  /** Extra field in the local header. */
  localExtra?: Uint8Array
  /** Local header overrides. */
  local?: {
    name?: string | Uint8Array
    method?: number
    flags?: number
    crc?: number
    size?: number
    compressedSize?: number
  }
  /** Write only the central header (pointing at `localOffset`). */
  centralOnly?: boolean
  /** Local header offset the central header records. Default where the builder wrote it. */
  localOffset?: number
  /** Disk number start in the central header. Default 0. */
  diskStart?: number
}

/** Options for the archive as a whole. */
export interface RawZipOptions {
  /** End record comment. */
  comment?: Uint8Array
  /** Bytes appended after the end record. */
  trailing?: Uint8Array
  /** Bytes written before the first local header. */
  leading?: Uint8Array
  /** Entry count written in the end record (both fields). Default the central header count. */
  entryCount?: number
  /** Central directory size written in the end record. Default the real size. */
  centralSize?: number
  /** Disk number written in the end record. Default 0. */
  disk?: number
  /** Bytes appended inside the central directory, after the last header. */
  centralPadding?: Uint8Array
  /**
   * Write ZIP64 everywhere: sizes and offsets `0xFFFFFFFF` with ZIP64 extra fields, end record
   * fields at their maximum, plus the ZIP64 end record and locator.
   */
  zip64?: boolean
}

const utf8 = (value: string | Uint8Array): Uint8Array =>
  typeof value === 'string' ? new TextEncoder().encode(value) : value

const u64 = (value: number): Buffer => {
  const buffer = Buffer.alloc(8)
  buffer.writeBigUInt64LE(BigInt(value))
  return buffer
}

const extraField = (tag: number, data: Uint8Array): Buffer => {
  const header = Buffer.alloc(4)
  header.writeUInt16LE(tag, 0)
  header.writeUInt16LE(data.length, 2)
  return Buffer.concat([header, data])
}

/** A computed entry with every field resolved. */
interface ResolvedEntry {
  entry: RawEntry
  name: Uint8Array
  stored: Uint8Array
  method: number
  flags: number
  crc: number
  size: number
  compressedSize: number
}

const resolve = (entry: RawEntry): ResolvedEntry => {
  const data = utf8(entry.data ?? '')
  const method = entry.method ?? 0
  const stored = entry.stored ?? (method === 8 ? deflateRawSync(data) : data)
  return {
    entry,
    name: utf8(entry.name),
    stored,
    method,
    flags: entry.flags ?? 0x0800,
    crc: entry.crc ?? crc32(data),
    size: entry.size ?? data.length,
    compressedSize: entry.compressedSize ?? stored.length,
  }
}

/**
 * The local file header and stored data of one entry.
 *
 * @param entry - The entry.
 * @param zip64 - Whether to write ZIP64 sizes.
 * @returns The bytes.
 */
export const localRecord = (entry: RawEntry, zip64 = false): Buffer => {
  const resolved = resolve(entry)
  const local = entry.local ?? {}
  const name = local.name === undefined ? resolved.name : utf8(local.name)
  const size = local.size ?? resolved.size
  const compressedSize = local.compressedSize ?? resolved.compressedSize
  const extra = Buffer.concat([
    zip64 ? extraField(0x0001, Buffer.concat([u64(size), u64(compressedSize)])) : Buffer.alloc(0),
    entry.localExtra ?? Buffer.alloc(0),
  ])
  const header = Buffer.alloc(30)
  header.writeUInt32LE(0x04034b50, 0)
  header.writeUInt16LE(zip64 ? 45 : 20, 4)
  header.writeUInt16LE(local.flags ?? resolved.flags, 6)
  header.writeUInt16LE(local.method ?? resolved.method, 8)
  header.writeUInt16LE(entry.dosTime ?? 0, 10)
  header.writeUInt16LE(entry.dosDate ?? 0, 12)
  header.writeUInt32LE(local.crc ?? resolved.crc, 14)
  header.writeUInt32LE(zip64 ? 0xffffffff : compressedSize, 18)
  header.writeUInt32LE(zip64 ? 0xffffffff : size, 22)
  header.writeUInt16LE(name.length, 26)
  header.writeUInt16LE(extra.length, 28)
  return Buffer.concat([header, name, extra, resolved.stored])
}

/**
 * Builds a ZIP archive from raw entries.
 *
 * @param entries - The entries, in order.
 * @param options - Archive-level overrides.
 * @returns The archive bytes.
 */
export const buildRawZip = (entries: RawEntry[], options: RawZipOptions = {}): Buffer => {
  const zip64 = options.zip64 ?? false
  const parts: Buffer[] = []
  let offset = 0
  if (options.leading) {
    parts.push(Buffer.from(options.leading))
    offset += options.leading.length
  }
  const offsets: number[] = []
  for (const entry of entries) {
    offsets.push(offset)
    if (entry.centralOnly) continue
    const record = localRecord(entry, zip64)
    parts.push(record)
    offset += record.length
  }
  const centralOffset = offset
  const central: Buffer[] = []
  entries.forEach((entry, index) => {
    const resolved = resolve(entry)
    const localOffset = entry.localOffset ?? offsets[index]
    const extra = Buffer.concat([
      zip64
        ? extraField(
            0x0001,
            Buffer.concat([u64(resolved.size), u64(resolved.compressedSize), u64(localOffset)]),
          )
        : Buffer.alloc(0),
      entry.centralExtra ?? Buffer.alloc(0),
    ])
    const header = Buffer.alloc(46)
    header.writeUInt32LE(0x02014b50, 0)
    header.writeUInt16LE(0x031e, 4)
    header.writeUInt16LE(zip64 ? 45 : 20, 6)
    header.writeUInt16LE(resolved.flags, 8)
    header.writeUInt16LE(resolved.method, 10)
    header.writeUInt16LE(entry.dosTime ?? 0, 12)
    header.writeUInt16LE(entry.dosDate ?? 0, 14)
    header.writeUInt32LE(resolved.crc, 16)
    header.writeUInt32LE(zip64 ? 0xffffffff : resolved.compressedSize, 20)
    header.writeUInt32LE(zip64 ? 0xffffffff : resolved.size, 24)
    header.writeUInt16LE(resolved.name.length, 28)
    header.writeUInt16LE(extra.length, 30)
    header.writeUInt16LE(entry.diskStart ?? 0, 34)
    header.writeUInt32LE(entry.externalAttributes ?? FILE_ATTRIBUTES, 38)
    header.writeUInt32LE(zip64 ? 0xffffffff : localOffset, 42)
    central.push(Buffer.concat([header, resolved.name, extra]))
  })
  if (options.centralPadding) central.push(Buffer.from(options.centralPadding))
  const centralBytes = Buffer.concat(central)
  const entryCount = options.entryCount ?? entries.length
  const centralSize = options.centralSize ?? centralBytes.length
  parts.push(centralBytes)

  if (zip64) {
    const recordOffset = centralOffset + centralBytes.length
    const record = Buffer.alloc(56)
    record.writeUInt32LE(0x06064b50, 0)
    record.writeBigUInt64LE(44n, 4)
    record.writeUInt16LE(0x032d, 12)
    record.writeUInt16LE(45, 14)
    record.writeUInt32LE(options.disk ?? 0, 16)
    record.writeUInt32LE(0, 20)
    record.writeBigUInt64LE(BigInt(entryCount), 24)
    record.writeBigUInt64LE(BigInt(entryCount), 32)
    record.writeBigUInt64LE(BigInt(centralSize), 40)
    record.writeBigUInt64LE(BigInt(centralOffset), 48)
    const locator = Buffer.alloc(20)
    locator.writeUInt32LE(0x07064b50, 0)
    locator.writeUInt32LE(0, 4)
    locator.writeBigUInt64LE(BigInt(recordOffset), 8)
    locator.writeUInt32LE(1, 16)
    parts.push(record, locator)
  }

  const comment = options.comment ?? new Uint8Array(0)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0)
  end.writeUInt16LE(zip64 ? 0xffff : (options.disk ?? 0), 4)
  end.writeUInt16LE(zip64 ? 0xffff : 0, 6)
  end.writeUInt16LE(zip64 ? 0xffff : entryCount, 8)
  end.writeUInt16LE(zip64 ? 0xffff : entryCount, 10)
  end.writeUInt32LE(zip64 ? 0xffffffff : centralSize, 12)
  end.writeUInt32LE(zip64 ? 0xffffffff : centralOffset, 16)
  end.writeUInt16LE(comment.length, 20)
  parts.push(end, Buffer.from(comment))
  if (options.trailing) parts.push(Buffer.from(options.trailing))
  return Buffer.concat(parts)
}

/**
 * Finds the offset of the first occurrence of a 4-byte little-endian signature.
 *
 * @param archive - The archive.
 * @param signature - The signature.
 * @param from - Where to start searching.
 * @returns The offset, or -1.
 */
export const findSignature = (archive: Uint8Array, signature: number, from = 0): number => {
  const needle = Buffer.alloc(4)
  needle.writeUInt32LE(signature)
  return Buffer.from(archive.buffer, archive.byteOffset, archive.byteLength).indexOf(needle, from)
}
