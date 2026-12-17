/**
 * The error every archive provider rejects with when it refuses an archive or an entry.
 *
 * @module
 */

/**
 * Why an archive or entry was refused.
 *
 * - `unsafe-path` — absolute path, drive letter, backslash, `..` segment, control character,
 *   malformed Unicode or empty path (Zip Slip).
 * - `duplicate-path` — two entries land on the same path, or a file and a directory share one
 *   (compared case-insensitively and after Unicode normalization).
 * - `unsafe-entry-type` — a symbolic link, device or socket entry.
 * - `directory-not-allowed` — a directory in an archive read with `allowDirectories: false`.
 * - `invalid-entry` — an entry that cannot be written (directory with data, invalid date, name
 *   too long).
 * - `too-many-entries` / `entry-too-large` / `archive-too-large` / `compression-ratio-exceeded`
 *   — an `ArchiveExtractOptions` limit was exceeded (Zip Bomb).
 * - `size-mismatch` — an entry decompresses to a size other than the one it declares.
 * - `crc-mismatch` — an entry's decompressed bytes fail its checksum.
 * - `corrupt` — the archive is malformed or truncated.
 * - `unsupported` — a valid archive feature this provider cannot read or write (encryption,
 *   another compression method, split archives).
 */
export type ArchiveErrorCode =
  | 'unsafe-path'
  | 'duplicate-path'
  | 'unsafe-entry-type'
  | 'directory-not-allowed'
  | 'invalid-entry'
  | 'too-many-entries'
  | 'entry-too-large'
  | 'archive-too-large'
  | 'compression-ratio-exceeded'
  | 'size-mismatch'
  | 'crc-mismatch'
  | 'corrupt'
  | 'unsupported'

/** The HTTP status each code is answered with: limits 413, unsupported features 415, else 400. */
const STATUS_BY_CODE: Record<ArchiveErrorCode, number> = {
  'unsafe-path': 400,
  'duplicate-path': 400,
  'unsafe-entry-type': 400,
  'directory-not-allowed': 400,
  'invalid-entry': 400,
  'too-many-entries': 413,
  'entry-too-large': 413,
  'archive-too-large': 413,
  'compression-ratio-exceeded': 413,
  'size-mismatch': 400,
  'crc-mismatch': 400,
  corrupt: 400,
  unsupported: 415,
}

/** Longest entry path an error message quotes before it is shortened. */
const MAX_QUOTED_PATH_LENGTH = 200

/**
 * Quotes an (untrusted) entry path for an error message: JSON-escaped, so control characters
 * cannot reach a log or terminal raw, and shortened past 200 characters.
 *
 * @param path - The entry path as found in the archive or passed by the caller.
 * @returns The quoted path.
 */
export const quoteArchivePath = (path: string): string =>
  JSON.stringify(
    path.length > MAX_QUOTED_PATH_LENGTH ? `${path.slice(0, MAX_QUOTED_PATH_LENGTH)}…` : path,
  )

/**
 * The translation key for a code: `archive.error.` plus the code in camelCase
 * (`unsafe-path` → `archive.error.unsafePath`).
 *
 * @param code - The error code.
 * @returns The translation key.
 */
export const archiveErrorKey = (code: ArchiveErrorCode): string =>
  `archive.error.${code.replace(/-([a-z])/g, (_match, letter: string) => letter.toUpperCase())}`

/**
 * Options for an {@link ArchiveError}.
 */
export interface ArchiveErrorOptions {
  /** The entry path the error is about, as found in the archive or passed by the caller. */
  entryPath?: string
  /** The underlying error (a zlib failure, …). */
  cause?: unknown
}

/**
 * An archive or entry an archive provider refused. Tagged with a numeric `statusCode` and a
 * string `errorKey`, so the API's error responder answers it as a 4xx with that key rather than
 * a 500: a bad archive is the uploader's error, not the server's.
 *
 * @example
 * ```typescript
 * import { ArchiveError, extractArchive } from '@molecule/api-archive'
 *
 * try {
 *   const entries = await extractArchive(upload)
 * } catch (error) {
 *   if (error instanceof ArchiveError && error.code === 'archive-too-large') {
 *     // tell the user the upload is too big
 *   }
 *   throw error
 * }
 * ```
 */
export class ArchiveError extends Error {
  /** Why the archive was refused. */
  readonly code: ArchiveErrorCode
  /** The HTTP status the refusal is answered with (400, 413 or 415). */
  readonly statusCode: number
  /** The translation key of the message (`archive.error.unsafePath`). */
  readonly errorKey: string
  /** The entry path the error is about, when it is about one. */
  readonly entryPath?: string

  /**
   * A refused archive or entry.
   *
   * @param code - Why it was refused.
   * @param message - Plain-English message: what is wrong and what the user can do.
   * @param options - The entry path and underlying cause.
   */
  constructor(code: ArchiveErrorCode, message: string, options: ArchiveErrorOptions = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause })
    this.name = 'ArchiveError'
    this.code = code
    this.statusCode = STATUS_BY_CODE[code]
    this.errorKey = archiveErrorKey(code)
    if (options.entryPath !== undefined) this.entryPath = options.entryPath
  }
}

/**
 * Whether a value is an {@link ArchiveError}, also after it crossed a module-instance boundary
 * (two copies of this package), where `instanceof` fails.
 *
 * @param error - Any caught value.
 * @param code - When given, also require this code.
 * @returns `true` when `error` is an archive error (with `code`, when given).
 */
export const isArchiveError = (error: unknown, code?: ArchiveErrorCode): error is ArchiveError => {
  if (!(error instanceof Error) || error.name !== 'ArchiveError') return false
  const actual = (error as { code?: unknown }).code
  if (typeof actual !== 'string' || !Object.hasOwn(STATUS_BY_CODE, actual)) return false
  return code === undefined || actual === code
}
