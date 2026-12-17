/**
 * Default extraction limits and their resolution against caller options.
 *
 * @module
 */

import { ArchiveError, quoteArchivePath } from './errors.js'
import type { ArchiveEntryInfo, ArchiveExtractOptions } from './types.js'

/** One kibibyte (1024 bytes). */
const KIB = 1024

/** One mebibyte (1024 × 1024 bytes). */
const MIB = 1024 * KIB

/**
 * Extraction limits with every value present.
 */
export type ResolvedArchiveExtractLimits = Required<ArchiveExtractOptions>

/**
 * The limits applied to an untrusted archive when the caller passes none: 1000 entries, 50 MiB
 * per entry, 200 MiB in total, compression ratio 100, directories allowed.
 */
export const DEFAULT_ARCHIVE_EXTRACT_LIMITS: Readonly<ResolvedArchiveExtractLimits> = Object.freeze(
  {
    maxEntries: 1000,
    maxEntryUncompressedBytes: 50 * MIB,
    maxTotalUncompressedBytes: 200 * MIB,
    maxCompressionRatio: 100,
    allowDirectories: true,
  },
)

/**
 * Entries that decompress to at most this many bytes (100 KiB) are exempt from
 * `maxCompressionRatio`: a small, highly repetitive file (a blank CSV template) legitimately
 * compresses past 100:1, and the entry and total limits still bound it.
 */
export const ARCHIVE_RATIO_GRACE_BYTES = 100 * 1024

/** The limits that count something, and so must be positive integers. */
const INTEGER_LIMITS = [
  'maxEntries',
  'maxEntryUncompressedBytes',
  'maxTotalUncompressedBytes',
] as const

/**
 * Fills in the default for every limit the caller left out, and checks the ones it passed.
 *
 * @param options - The caller's extraction options.
 * @returns Every limit, resolved.
 * @throws {RangeError} When a count limit is not a positive safe integer, `maxCompressionRatio`
 *   is not a finite number of at least 1, or `allowDirectories` is not a boolean — a programming
 *   error, so it is not an `ArchiveError`.
 */
export const resolveArchiveExtractLimits = (
  options: ArchiveExtractOptions = {},
): ResolvedArchiveExtractLimits => {
  const limits: ResolvedArchiveExtractLimits = { ...DEFAULT_ARCHIVE_EXTRACT_LIMITS }
  for (const name of INTEGER_LIMITS) {
    const value = options[name]
    if (value === undefined) continue
    if (!Number.isSafeInteger(value) || value < 1) {
      throw new RangeError(
        `${name} must be a positive integer (got ${String(value)}); limits cannot be switched off.`,
      )
    }
    limits[name] = value
  }
  if (options.maxCompressionRatio !== undefined) {
    const ratio = options.maxCompressionRatio
    if (!Number.isFinite(ratio) || ratio < 1) {
      throw new RangeError(
        `maxCompressionRatio must be a finite number of at least 1 (got ${String(ratio)}).`,
      )
    }
    limits.maxCompressionRatio = ratio
  }
  if (options.allowDirectories !== undefined) {
    if (typeof options.allowDirectories !== 'boolean') {
      throw new RangeError(
        `allowDirectories must be a boolean (got ${String(options.allowDirectories)}).`,
      )
    }
    limits.allowDirectories = options.allowDirectories
  }
  return limits
}

/**
 * A byte count for a message: whole MiB or KiB when it is one (`50 MiB`), else bytes.
 *
 * @param bytes - The byte count.
 * @returns The readable size.
 */
export const formatArchiveBytes = (bytes: number): string => {
  if (bytes >= MIB && bytes % MIB === 0) return `${bytes / MIB} MiB`
  if (bytes >= KIB && bytes % KIB === 0) return `${bytes / KIB} KiB`
  return `${bytes} bytes`
}

/**
 * Enforces resolved extraction limits over one archive, entry by entry, from the sizes the
 * archive declares — before anything is decompressed. Every provider (and the core's own
 * post-check) uses it, so a limit means the same thing, with the same message, on every bond.
 *
 * @example
 * ```typescript
 * const guard = new ArchiveLimitGuard(resolveArchiveExtractLimits(options))
 * guard.checkEntryCount(declaredEntryCount) // before parsing the entries
 * for (const entry of entries) guard.addEntry(entry) // sizes as declared
 * ```
 */
export class ArchiveLimitGuard {
  /** The limits this guard enforces. */
  readonly limits: Readonly<ResolvedArchiveExtractLimits>
  /** Entries accepted so far. */
  #entries = 0
  /** Uncompressed bytes accepted so far. */
  #totalBytes = 0

  /**
   * A guard over one archive.
   *
   * @param limits - The resolved limits (`resolveArchiveExtractLimits()`).
   */
  constructor(limits: Readonly<ResolvedArchiveExtractLimits>) {
    this.limits = limits
  }

  /**
   * Refuses an archive that declares more entries than `maxEntries`. Call it with the count the
   * archive's index declares, before reading the entries themselves.
   *
   * @param count - The declared entry count.
   * @throws {ArchiveError} `too-many-entries` when `count` exceeds the limit.
   */
  checkEntryCount(count: number): void {
    if (count > this.limits.maxEntries) {
      throw new ArchiveError(
        'too-many-entries',
        `The archive has more than ${this.limits.maxEntries} entries. Split it into smaller archives and try again.`,
      )
    }
  }

  /**
   * Accepts one entry, or refuses it for the first limit it breaks.
   *
   * @param entry - The entry's normalized path, kind and declared sizes.
   * @throws {ArchiveError} `directory-not-allowed`, `too-many-entries`, `entry-too-large`,
   *   `archive-too-large` or `compression-ratio-exceeded`.
   */
  addEntry(
    entry: Pick<ArchiveEntryInfo, 'path' | 'isDirectory' | 'size' | 'compressedSize'>,
  ): void {
    const { limits } = this
    const options = { entryPath: entry.path }
    if (!limits.allowDirectories && (entry.isDirectory || entry.path.includes('/'))) {
      throw new ArchiveError(
        'directory-not-allowed',
        `The archive contains folders (${quoteArchivePath(entry.path)}). Upload an archive of files only, with no folders.`,
        options,
      )
    }
    this.checkEntryCount(this.#entries + 1)
    if (entry.size > limits.maxEntryUncompressedBytes) {
      throw new ArchiveError(
        'entry-too-large',
        `${quoteArchivePath(entry.path)} is larger than the ${formatArchiveBytes(limits.maxEntryUncompressedBytes)} limit for one file. Remove it from the archive and try again.`,
        options,
      )
    }
    if (this.#totalBytes + entry.size > limits.maxTotalUncompressedBytes) {
      throw new ArchiveError(
        'archive-too-large',
        `The archive's files add up to more than the ${formatArchiveBytes(limits.maxTotalUncompressedBytes)} limit. Split it into smaller archives and try again.`,
        options,
      )
    }
    if (
      entry.size > ARCHIVE_RATIO_GRACE_BYTES &&
      entry.size > entry.compressedSize * limits.maxCompressionRatio
    ) {
      throw new ArchiveError(
        'compression-ratio-exceeded',
        `${quoteArchivePath(entry.path)} expands to more than ${limits.maxCompressionRatio} times its compressed size, which is not allowed. Remove it from the archive and try again.`,
        options,
      )
    }
    this.#entries += 1
    this.#totalBytes += entry.size
  }
}
