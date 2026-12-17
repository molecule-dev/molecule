/**
 * Type definitions for the archive core interface.
 *
 * @module
 */

/**
 * One entry to write into a new archive.
 *
 * A `path` that ends in `/` (with empty `data`) writes an explicit directory entry. Directories
 * that hold files never need one: `reports/2026/q1.csv` implies `reports/` and `reports/2026/`.
 */
export interface ArchiveEntryInput {
  /**
   * Relative path inside the archive, `/`-separated (`reports/2026/q1.csv`). Absolute paths,
   * drive letters, backslashes, `..` segments, control characters and colliding duplicates are
   * refused with an `ArchiveError` (`unsafe-path` / `duplicate-path`).
   */
  path: string
  /** File contents. A string is written as UTF-8. Must be empty for a directory entry. */
  data: Uint8Array | string
  /** Last-modified time stored with the entry. Omitted: no timestamp is stored. */
  modifiedAt?: Date
  /**
   * Whether to compress this entry. Default `true`; the bond still stores it uncompressed when
   * compression would not make it smaller. Pass `false` for data that is already compressed
   * (JPEG, PNG, MP4, nested archives).
   */
  compress?: boolean
}

/**
 * One entry read back from an archive.
 */
export interface ArchiveEntry {
  /**
   * Normalized relative path: `/`-separated, no leading `./`, no trailing `/` (check
   * `isDirectory`). Always safe to join under a destination directory.
   */
  path: string
  /** Uncompressed contents, CRC-checked. Empty for a directory. */
  data: Uint8Array
  /** Uncompressed size in bytes. */
  size: number
  /** Size in bytes as stored in the archive. */
  compressedSize: number
  /** Last-modified time, when the archive records a valid one. */
  modifiedAt?: Date
  /** Whether the entry is a directory (no contents). */
  isDirectory: boolean
}

/**
 * An entry as `listArchive()` reports it: everything except the contents.
 */
export type ArchiveEntryInfo = Omit<ArchiveEntry, 'data'>

/**
 * Options for creating an archive.
 */
export interface ArchiveCreateOptions {
  /** Compression level, an integer from `0` (store only) to `9` (smallest). Default `6`. */
  level?: number
  /** Archive comment (UTF-8, at most 65535 bytes). */
  comment?: string
}

/**
 * Limits applied when listing or extracting an UNTRUSTED archive. Every limit has a safe
 * default (`DEFAULT_ARCHIVE_EXTRACT_LIMITS`); a limit can be raised or lowered but never switched
 * off — each must be a finite positive number.
 */
export interface ArchiveExtractOptions {
  /** Most entries (files and directories) the archive may hold. Default `1000`. */
  maxEntries?: number
  /** Most bytes all entries may decompress to, together. Default 200 MiB. */
  maxTotalUncompressedBytes?: number
  /** Most bytes one entry may decompress to. Default 50 MiB. */
  maxEntryUncompressedBytes?: number
  /**
   * Highest uncompressed-to-compressed size ratio one entry may have. Default `100`. Entries
   * that decompress to at most `ARCHIVE_RATIO_GRACE_BYTES` (100 KiB) are exempt, so small,
   * highly repetitive files stay readable.
   */
  maxCompressionRatio?: number
  /**
   * Whether the archive may contain directories. Default `true`. `false` accepts only a flat
   * archive: any directory entry, or any path with a `/` in it, is refused with
   * `directory-not-allowed`.
   */
  allowDirectories?: boolean
}

/**
 * Archive provider interface — what every archive bond (`@molecule/api-archive-zip`, …)
 * implements.
 *
 * @remarks
 * A conforming provider MUST, on `list()` and `extract()` alike: validate every entry path with
 * `normalizeArchivePath()`, refuse colliding paths (`ArchivePathSet`), refuse links and other
 * special entry types, and enforce every `ArchiveExtractOptions` limit before it decompresses
 * anything. `extract()` MUST also cap the bytes it actually decompresses at the size the archive
 * declares (so a forged size cannot exhaust memory) and verify each entry's checksum. Failures
 * reject with an `ArchiveError`.
 */
export interface ArchiveProvider {
  /** Provider name (`'zip'`). */
  readonly name: string
  /** MIME type of the archives this provider writes (`'application/zip'`). */
  readonly contentType: string
  /** File extension without the leading dot (`'zip'`). */
  readonly extension: string

  /**
   * Builds an archive in memory.
   *
   * @param entries - The entries to write, in order.
   * @param options - Compression level and archive comment.
   * @returns The archive bytes.
   */
  create(entries: readonly ArchiveEntryInput[], options?: ArchiveCreateOptions): Promise<Uint8Array>

  /**
   * Lists an archive's entries without decompressing them. Applies every safety check and limit
   * `extract()` applies, except the ones that need the decompressed bytes (actual size, checksum).
   *
   * @param archive - The archive bytes.
   * @param options - Limits for an untrusted archive.
   * @returns The entries, in archive order, without their contents.
   */
  list(archive: Uint8Array, options?: ArchiveExtractOptions): Promise<ArchiveEntryInfo[]>

  /**
   * Decompresses every entry of an archive into memory, after validating paths, entry types and
   * limits, and verifying each entry's actual size and checksum.
   *
   * @param archive - The archive bytes.
   * @param options - Limits for an untrusted archive.
   * @returns The entries, in archive order, with their contents.
   */
  extract(archive: Uint8Array, options?: ArchiveExtractOptions): Promise<ArchiveEntry[]>
}
