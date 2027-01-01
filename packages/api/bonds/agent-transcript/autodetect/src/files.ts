/**
 * Safe, realpath-contained file loader for explicitly declared transcript files.
 *
 * Parses declared files via `reader.detect(input)` and `reader.read(input)`
 * (defaults to the autodetect provider), resolving each declared relative path
 * independently against one or more explicit permitted roots without ever
 * mutating a shared directory across sibling entries. Use
 * {@link prepareTranscriptArtifacts} with optional `outputName` mapping to
 * produce collision-free, deeply frozen publication artifacts. Rejects path
 * traversal, symlink escapes, duplicate names, and (by default) missing or
 * unrecognized declared files.
 *
 * @module
 */

import { existsSync, lstatSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { isAbsolute, resolve, sep } from 'node:path'

import type {
  AgentFileWrite,
  AgentSession,
  AgentTranscriptReader,
  AgentTurn,
} from '@molecule/api-agent-transcript'

import { provider as defaultReader } from './provider.js'

/** One validated transcript path resolved independently against explicit permitted roots. */
export interface ResolvedTranscriptFilePath {
  /** The declared relative filename (normalized with forward slashes). */
  readonly fileName: string
  /** The resolved, realpath-verified absolute path inside the matching permitted root. */
  readonly path: string
  /** The realpath-resolved permitted root directory that contained this file. */
  readonly root: string
}

/** One validated transcript file read from disk and parsed into a normalized session. */
export interface LoadedTranscriptFile {
  /** The declared relative filename (normalized with forward slashes). */
  fileName: string
  /** The resolved, realpath-verified absolute path inside its permitted transcript root. */
  path: string
  /** The raw UTF-8 text of the transcript file. */
  text: string
  /** The normalized coding-agent session parsed by the reader. */
  session: AgentSession
}

/** One explicitly declared transcript prepared for static publication. */
export interface PublishedTranscriptArtifact {
  /** The declared relative filename inside the source transcript root. */
  readonly fileName: string
  /** Validated, collision-free relative output path for publication. */
  readonly outputName: string
  /** Raw UTF-8 transcript text from the explicitly declared file. */
  readonly text: string
  /** Deeply frozen parsed coding-agent session (preserving per-turn and session model identities). */
  readonly session: AgentSession
}

/** Options for {@link prepareTranscriptArtifacts}. */
export interface PrepareTranscriptArtifactsOptions {
  /**
   * Derive the relative output filename for each declared transcript.
   * Defaults to preserving `file.fileName` (forward-slash normalized).
   * Pass a custom mapper (for example `basename(file.fileName)` for flat
   * publication); traversal and duplicate output names always throw.
   */
  outputName?: (file: LoadedTranscriptFile) => string
}

/** Options for {@link readTranscriptFiles}. */
export interface ReadTranscriptFilesOptions {
  /** Reader to use (defaults to the autodetect provider). */
  reader?: AgentTranscriptReader
  /**
   * Fail loudly if any declared file is unrecognized by the reader (default `true`).
   * Set `false` only when callers intentionally mix non-transcript attachments alongside exports.
   */
  strict?: boolean
}

interface PermittedRoot {
  readonly raw: string
  readonly real: string
  readonly prefix: string
}

/**
 * Validates that a declared transcript filename is a safe relative path with
 * no traversal, drive prefix, backslash, or NUL byte.
 *
 * @param raw - The declared relative filename.
 * @returns The normalized forward-slash relative path.
 */
function validateDeclaredName(raw: string): string {
  if (typeof raw !== 'string' || raw.trim().length === 0) {
    throw new Error('Transcript filename must be a non-empty string')
  }
  if (raw.includes('\0') || raw.includes('\\')) {
    throw new Error(`Invalid transcript filename "${raw}": NUL bytes and backslashes are forbidden`)
  }
  if (isAbsolute(raw) || /^[a-zA-Z]:/.test(raw) || raw.startsWith('/')) {
    throw new Error(`Invalid transcript filename "${raw}": absolute paths are forbidden`)
  }
  const parts = raw.split('/')
  if (parts.some((seg) => seg === '' || seg === '.' || seg === '..')) {
    throw new Error(
      `Invalid transcript filename "${raw}": empty, ".", and ".." path segments are forbidden`,
    )
  }
  return parts.join('/')
}

/**
 * Normalizes and validates one or more explicit permitted root directories.
 *
 * @param transcriptDir - Single permitted directory or ordered list of explicit permitted roots.
 * @param referencedFiles - Declared filenames used in error messages if no permitted root exists.
 * @returns Immutable list of existing realpath-resolved permitted roots in caller order.
 */
function preparePermittedRoots(
  transcriptDir: string | readonly string[],
  referencedFiles: readonly string[],
): { readonly rawRoots: readonly string[]; readonly roots: readonly PermittedRoot[] } {
  const rawRoots = typeof transcriptDir === 'string' ? [transcriptDir] : [...transcriptDir]
  if (rawRoots.length === 0) {
    throw new Error('At least one permitted transcript root directory is required')
  }
  for (const dir of rawRoots) {
    if (typeof dir !== 'string' || dir.trim().length === 0 || dir.includes('\0')) {
      throw new Error(`Invalid transcript root directory: ${JSON.stringify(dir)}`)
    }
  }

  const roots: PermittedRoot[] = []
  const seenReal = new Set<string>()
  for (const raw of rawRoots) {
    if (!existsSync(raw)) continue
    const real = realpathSync(raw)
    if (!statSync(real).isDirectory()) {
      throw new Error(`Permitted transcript root is not a directory: ${raw}`)
    }
    if (seenReal.has(real)) continue
    seenReal.add(real)
    const prefix = real.endsWith(sep) ? real : `${real}${sep}`
    roots.push(Object.freeze({ raw, real, prefix }))
  }

  if (roots.length === 0) {
    if (rawRoots.length === 1) {
      throw new Error(
        `Transcript directory does not exist: ${rawRoots[0]} (referenced by ${referencedFiles.join(', ')})`,
      )
    }
    throw new Error(
      `None of the permitted transcript directories exist: ${rawRoots.join(', ')} (referenced by ${referencedFiles.join(', ')})`,
    )
  }

  return Object.freeze({
    rawRoots: Object.freeze(rawRoots),
    roots: Object.freeze(roots),
  })
}

/**
 * Independently resolves a single declared relative filename against an
 * immutable ordered list of prepared permitted roots, enforcing per-root
 * symlink realpath containment without ever mutating shared roots.
 *
 * @param roots - Prepared permitted root directories in caller order.
 * @param rawRoots - Original root strings for diagnostics.
 * @param rawFileName - Declared relative path for one transcript.
 * @returns Deeply frozen resolved path metadata.
 */
function resolveAgainstPreparedRoots(
  roots: readonly PermittedRoot[],
  rawRoots: readonly string[],
  rawFileName: string,
): ResolvedTranscriptFilePath {
  const fileName = validateDeclaredName(rawFileName)

  for (const root of roots) {
    const candidate = resolve(root.real, fileName)
    if (!candidate.startsWith(root.prefix)) {
      throw new Error(`Transcript path "${rawFileName}" escapes base directory ${root.raw}`)
    }

    let entryLstat: ReturnType<typeof lstatSync>
    try {
      entryLstat = lstatSync(candidate)
    } catch (error) {
      const code = (error as { code?: unknown }).code
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        continue
      }
      throw error
    }

    if (entryLstat.isSymbolicLink() && !existsSync(candidate)) {
      throw new Error(`Transcript symlink "${fileName}" is broken in base directory ${root.raw}`)
    }

    const targetReal = realpathSync(candidate)
    if (!targetReal.startsWith(root.prefix)) {
      throw new Error(
        `Transcript symlink "${fileName}" resolves outside base directory ${root.raw}`,
      )
    }

    const stat = statSync(targetReal)
    if (!stat.isFile()) {
      throw new Error(`Declared transcript path is not a regular file: ${fileName}`)
    }

    return Object.freeze({
      fileName,
      path: targetReal,
      root: root.real,
    })
  }

  if (rawRoots.length === 1) {
    throw new Error(`Declared transcript file not found: ${fileName} (in ${rawRoots[0]})`)
  }
  throw new Error(
    `Declared transcript file not found: ${fileName} (searched: ${rawRoots.join(', ')})`,
  )
}

/**
 * Independently resolves one declared relative transcript path against one or
 * more explicit permitted root directories.
 *
 * Supports mixed bare filenames (such as `'session.txt'`) and prefixed relative
 * paths (such as `'post-slug/session.txt'`) across ordered permitted roots (for
 * example `[postTranscriptDir, sharedTranscriptsRoot]`) without mutating any
 * root state. Rejects `..`, `.`, empty segments, backslashes, leading `/`,
 * drive prefixes, NUL bytes, broken symlinks, symlink escapes outside the
 * matching root, and non-regular files.
 *
 * @param permittedRoots - Single permitted directory or ordered list of explicit permitted roots.
 * @param fileName - Declared relative path for one transcript file.
 * @returns Deeply frozen {@link ResolvedTranscriptFilePath}.
 * @throws {Error} On invalid path syntax, missing roots/files, symlink escape, or non-regular file.
 */
export function resolveTranscriptFilePath(
  permittedRoots: string | readonly string[],
  fileName: string,
): ResolvedTranscriptFilePath {
  const validated = validateDeclaredName(fileName)
  const { rawRoots, roots } = preparePermittedRoots(permittedRoots, [validated])
  return resolveAgainstPreparedRoots(roots, rawRoots, validated)
}

/**
 * Safely reads and parses an explicit list of transcript files located inside
 * one or more explicit permitted root directories, resolving EVERY declared
 * path independently without mutating a shared root across sibling entries.
 *
 * Supports mixed bare filenames (`'session.txt'`) and prefixed relative paths
 * (`'post-slug/session.txt'`) when callers pass explicit ordered roots such as
 * `[join(transcriptsRoot, slug), transcriptsRoot]`. Enforces per-root
 * symlink-safe realpath containment and rejects traversal, duplicate names,
 * duplicate resolved files, missing files, and (unless `strict: false`)
 * unrecognized formats.
 *
 * Never sweeps unlisted files from disk: callers pass the exact filenames
 * declared by the document (e.g. post front matter).
 *
 * @param transcriptDir - Trusted base directory or ordered list of explicit permitted root directories.
 * @param fileNames - Explicit list of declared relative filenames inside the permitted root(s).
 * @param options - Optional reader override and strictness setting.
 * @returns The validated and parsed transcript files, in declaration order.
 * @throws {Error} On traversal, symlink escape, duplicates, missing files, or unrecognized transcripts.
 */
export function readTranscriptFiles(
  transcriptDir: string | readonly string[],
  fileNames: readonly string[],
  options: ReadTranscriptFilesOptions = {},
): LoadedTranscriptFile[] {
  if (fileNames.length === 0) return []
  const reader = options.reader ?? defaultReader
  const strict = options.strict !== false

  const { rawRoots, roots } = preparePermittedRoots(transcriptDir, fileNames)
  const seenNames = new Set<string>()
  const seenRealPaths = new Map<string, string>()
  const loaded: LoadedTranscriptFile[] = []

  for (const raw of fileNames) {
    const fileName = validateDeclaredName(raw)
    if (seenNames.has(fileName)) {
      throw new Error(`Duplicate transcript filename "${fileName}" in ${rawRoots.join(', ')}`)
    }
    seenNames.add(fileName)

    const resolved = resolveAgainstPreparedRoots(roots, rawRoots, fileName)
    const existingForRealPath = seenRealPaths.get(resolved.path)
    if (existingForRealPath !== undefined) {
      throw new Error(
        `Duplicate transcript file "${fileName}" resolves to the same file as "${existingForRealPath}"`,
      )
    }
    seenRealPaths.set(resolved.path, fileName)

    const text = readFileSync(resolved.path, 'utf8')
    const input = { text, fileName }
    if (!reader.detect(input)) {
      if (strict) {
        throw new Error(
          `Unrecognized transcript format for declared file "${fileName}" in ${resolved.root}`,
        )
      }
      continue
    }
    const session = reader.read(input)
    loaded.push({ fileName, path: resolved.path, text, session })
  }

  return loaded
}

/**
 * Defensively clones and deep-freezes an {@link AgentSession} so published
 * transcript artifacts remain immutable even if callers later mutate the
 * original {@link LoadedTranscriptFile} objects.
 *
 * @param session - Normalized coding-agent session to freeze.
 * @returns Deeply frozen clone of `session`.
 */
function freezeAgentSession(session: AgentSession): AgentSession {
  const frozenTurns: AgentTurn[] = session.turns.map((turn) => {
    const frozenFiles: AgentFileWrite[] = turn.files.map((fileWrite) =>
      Object.freeze({
        path: fileWrite.path,
        kind: fileWrite.kind,
        text: fileWrite.text,
        complete: fileWrite.complete,
      }),
    )
    return Object.freeze({
      role: turn.role,
      text: turn.text,
      ...(turn.timestamp !== undefined ? { timestamp: turn.timestamp } : {}),
      ...(turn.model !== undefined ? { model: turn.model } : {}),
      files: Object.freeze(frozenFiles) as AgentFileWrite[],
    })
  })

  return Object.freeze({
    format: session.format,
    harness: session.harness,
    ...(session.harnessVersion !== undefined ? { harnessVersion: session.harnessVersion } : {}),
    ...(session.model !== undefined ? { model: session.model } : {}),
    ...(session.startedAt !== undefined ? { startedAt: session.startedAt } : {}),
    turns: Object.freeze(frozenTurns) as AgentTurn[],
  })
}

/**
 * Prepares explicitly loaded transcript files (from {@link readTranscriptFiles})
 * for static publication without ever sweeping undeclared files from disk.
 *
 * Validates every derived `outputName` against traversal, absolute paths,
 * backslashes, NUL bytes, and `.`/`..` segments, and rejects duplicate output
 * names (both exact and case-insensitive collisions) loudly so two declared
 * transcripts can never silently overwrite one another. Returns deeply frozen
 * immutable artifacts (including frozen `session` clones).
 *
 * @param files - Explicitly declared transcripts returned by {@link readTranscriptFiles}.
 * @param options - Optional output-name mapper (defaults to preserving `file.fileName`).
 * @returns Deeply frozen publication artifacts in declaration order.
 * @throws {Error} On invalid or colliding output names.
 */
export function prepareTranscriptArtifacts(
  files: readonly LoadedTranscriptFile[],
  options: PrepareTranscriptArtifactsOptions = {},
): readonly PublishedTranscriptArtifact[] {
  if (files.length === 0) return Object.freeze([])
  const seenByLower = new Map<string, { fileName: string; outputName: string }>()
  const artifacts: PublishedTranscriptArtifact[] = []

  for (const file of files) {
    const rawOutput = options.outputName ? options.outputName(file) : file.fileName
    const outputName = validateDeclaredName(rawOutput)
    const folded = outputName.toLowerCase()
    const existing = seenByLower.get(folded)
    if (existing) {
      throw new Error(
        `Duplicate transcript output name "${outputName}" (from "${file.fileName}" and "${existing.fileName}")`,
      )
    }
    seenByLower.set(folded, { fileName: file.fileName, outputName })
    artifacts.push(
      Object.freeze({
        fileName: file.fileName,
        outputName,
        text: file.text,
        session: freezeAgentSession(file.session),
      }),
    )
  }

  return Object.freeze(artifacts)
}
