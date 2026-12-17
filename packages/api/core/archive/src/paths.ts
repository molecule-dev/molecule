/**
 * Entry-path safety: the one normalization and collision rule every archive provider applies,
 * on create and on extract (Zip Slip defense).
 *
 * @module
 */

import { ArchiveError, quoteArchivePath } from './errors.js'

/** Character code of `/`. */
const SLASH = 0x2f
/** Character code of `\`. */
const BACKSLASH = 0x5c
/** Character code of DEL, the last control character. */
const DEL = 0x7f
/** A drive-letter prefix (`C:`, `c:foo`): absolute or drive-relative on Windows. */
const DRIVE_PREFIX = /^[A-Za-z]:/
/** A segment of only dots and spaces (`..`, `...`, `. .`): Windows trims it to `..` or nothing. */
const DOTS_AND_SPACES = /^[. ]+$/

/**
 * Throws the `unsafe-path` error for one reason.
 *
 * @param rawPath - The path as given.
 * @param reason - What is wrong with it.
 * @throws {ArchiveError} Always, with code `unsafe-path`.
 */
const unsafe = (rawPath: string, reason: string): never => {
  throw new ArchiveError(
    'unsafe-path',
    `The archive path ${quoteArchivePath(rawPath)} is not allowed: ${reason}. Use a relative path made of plain folder and file names.`,
    { entryPath: rawPath },
  )
}

/**
 * Finds the first character that may not appear in an entry path: a control character
 * (including NUL), a backslash, or half of a surrogate pair on its own (which UTF-8 cannot encode,
 * so two different names would be written as the same bytes).
 *
 * @param path - The path to scan.
 * @returns Why the path is refused, or `undefined` when every character is allowed.
 */
const findForbiddenCharacter = (path: string): string | undefined => {
  for (let index = 0; index < path.length; index += 1) {
    const code = path.charCodeAt(index)
    if (code < 0x20 || code === DEL) return 'it contains a control character'
    if (code === BACKSLASH) return 'it contains a backslash (use "/" between folders)'
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = path.charCodeAt(index + 1)
      if (!(next >= 0xdc00 && next <= 0xdfff)) return 'it contains malformed Unicode'
      index += 1
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return 'it contains malformed Unicode'
    }
  }
  return undefined
}

/**
 * Normalizes an entry path and refuses every unsafe form. The result is a `/`-separated relative
 * path with no `.` or empty segments and no trailing `/`, safe to join under a destination
 * directory on any operating system.
 *
 * Refused (`ArchiveError` `unsafe-path`): an empty path; a control character or NUL; a backslash;
 * an absolute path (`/etc/passwd`, `//server/share`); a drive letter (`C:\…`, `C:foo`); a `..`
 * segment anywhere, or any segment made only of dots and spaces (`...`, `.. `), which Windows
 * trims to `..`; malformed Unicode; a path with nothing left after normalization (`./`).
 *
 * A trailing `/` marks a directory in the archive formats that use it; this function drops it,
 * so test `rawPath.endsWith('/')` first when that matters.
 *
 * @param rawPath - The path as found in the archive or passed by the caller.
 * @returns The normalized path.
 * @throws {TypeError} When `rawPath` is not a string.
 * @throws {ArchiveError} `unsafe-path` for every unsafe form above.
 */
export const normalizeArchivePath = (rawPath: string): string => {
  if (typeof rawPath !== 'string') {
    throw new TypeError(`An archive path must be a string (got ${typeof rawPath}).`)
  }
  if (rawPath.length === 0) return unsafe(rawPath, 'it is empty')
  const forbidden = findForbiddenCharacter(rawPath)
  if (forbidden !== undefined) return unsafe(rawPath, forbidden)
  if (rawPath.charCodeAt(0) === SLASH) return unsafe(rawPath, 'it is an absolute path')
  if (DRIVE_PREFIX.test(rawPath)) return unsafe(rawPath, 'it starts with a drive letter')

  const segments: string[] = []
  for (const segment of rawPath.split('/')) {
    if (segment === '' || segment === '.') continue
    if (DOTS_AND_SPACES.test(segment)) {
      return unsafe(rawPath, `it contains the segment ${quoteArchivePath(segment)}`)
    }
    segments.push(segment)
  }
  if (segments.length === 0) return unsafe(rawPath, 'it names no file or folder')
  return segments.join('/')
}

/**
 * The segment keys two paths collide under: case-insensitive and Unicode-normalized, because the
 * filesystems archives are extracted to (macOS, Windows) treat `Report.txt`, `report.txt` and
 * the decomposed form of `é` as the same name.
 *
 * @param path - A normalized path.
 * @returns The collision key of each segment.
 */
const collisionSegments = (path: string): string[] => path.normalize('NFC').toLowerCase().split('/')

/**
 * One name in the path tree.
 */
interface PathNode {
  /** The names directly inside this one. */
  readonly children: Map<string, PathNode>
  /** Whether an entry is a file at this path. */
  file: boolean
  /** Whether an explicit directory entry is at this path. */
  directory: boolean
}

/**
 * A node with no entry yet: a directory only some deeper path passes through.
 *
 * @returns The node.
 */
const createPathNode = (): PathNode => ({ children: new Map(), file: false, directory: false })

/**
 * Tracks the normalized paths of one archive and refuses collisions: the same path twice, two
 * paths that differ only in case or Unicode normalization, and a file whose path is also a
 * directory (`a` beside `a/b`, or `a` beside `a/`). Extracting such an archive would overwrite
 * one entry with another, or fail halfway through.
 *
 * @example
 * ```typescript
 * const paths = new ArchivePathSet()
 * paths.add('docs', true)
 * paths.add('docs/readme.md', false)
 * paths.add('DOCS/README.md', false) // throws ArchiveError 'duplicate-path'
 * ```
 */
export class ArchivePathSet {
  /** The root of the path tree, one node per collision-keyed segment (linear in path length). */
  readonly #root = createPathNode()

  /**
   * Records one entry, or refuses it when it collides with one recorded before. Nothing is
   * recorded when it is refused.
   *
   * @param path - The entry's normalized path (`normalizeArchivePath()`).
   * @param isDirectory - Whether the entry is a directory.
   * @throws {ArchiveError} `duplicate-path` when the entry collides.
   */
  add(path: string, isDirectory: boolean): void {
    const segments = collisionSegments(path)
    const last = segments.length - 1
    let node: PathNode | undefined = this.#root
    let collides = false
    for (let index = 0; index <= last && node !== undefined && !collides; index += 1) {
      node = node.children.get(segments[index])
      if (node === undefined) break
      collides =
        index < last
          ? node.file
          : node.file || node.directory || (!isDirectory && node.children.size > 0)
    }
    if (collides) {
      throw new ArchiveError(
        'duplicate-path',
        `The archive has more than one entry at ${quoteArchivePath(path)} (paths are compared ignoring case, and a file cannot share a path with a folder). Rename one of them and try again.`,
        { entryPath: path },
      )
    }
    let parent = this.#root
    for (const segment of segments) {
      let child = parent.children.get(segment)
      if (child === undefined) {
        child = createPathNode()
        parent.children.set(segment, child)
      }
      parent = child
    }
    if (isDirectory) parent.directory = true
    else parent.file = true
  }
}
