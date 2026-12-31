/**
 * Safe, realpath-contained file loader for explicitly declared transcript files.
 *
 * Rejects path traversal, symlink escapes, duplicate names, and (by default)
 * missing or unrecognized declared files so callers never silently drop
 * declared evidence or publish unlisted files from disk.
 *
 * @module
 */

import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { isAbsolute, resolve, sep } from 'node:path'

import type { AgentSession, AgentTranscriptReader } from '@molecule/api-agent-transcript'

import { provider as defaultReader } from './provider.js'

/** One validated transcript file read from disk and parsed into a normalized session. */
export interface LoadedTranscriptFile {
  /** The declared relative filename (normalized with forward slashes). */
  fileName: string
  /** The resolved, realpath-verified absolute path inside `transcriptDir`. */
  path: string
  /** The raw UTF-8 text of the transcript file. */
  text: string
  /** The normalized coding-agent session parsed by the reader. */
  session: AgentSession
}

/** One explicitly declared transcript prepared for static publication. */
export interface PublishedTranscriptArtifact {
  /** The declared relative filename inside the source transcript directory. */
  readonly fileName: string
  /** Validated, collision-free relative output path for publication. */
  readonly outputName: string
  /** Raw UTF-8 transcript text from the explicitly declared file. */
  readonly text: string
  /** Parsed coding-agent session (preserving per-turn and session model identities). */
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
 * Safely reads and parses an explicit list of transcript files located inside
 * `transcriptDir`, enforcing symlink-safe realpath containment and rejecting
 * traversal, duplicate names, missing files, and (unless `strict: false`)
 * unrecognized formats.
 *
 * Never sweeps unlisted files from disk: callers pass the exact filenames
 * declared by the document (e.g. post front matter).
 *
 * @param transcriptDir - Trusted base directory holding this document's transcript exports.
 * @param fileNames - Explicit list of declared relative filenames inside `transcriptDir`.
 * @param options - Optional reader override and strictness setting.
 * @returns The validated and parsed transcript files, in declaration order.
 * @throws {Error} On traversal, symlink escape, duplicates, missing files, or unrecognized transcripts.
 */
export function readTranscriptFiles(
  transcriptDir: string,
  fileNames: readonly string[],
  options: ReadTranscriptFilesOptions = {},
): LoadedTranscriptFile[] {
  if (fileNames.length === 0) return []
  const reader = options.reader ?? defaultReader
  const strict = options.strict !== false

  if (!existsSync(transcriptDir)) {
    throw new Error(
      `Transcript directory does not exist: ${transcriptDir} (referenced by ${fileNames.join(', ')})`,
    )
  }
  const rootReal = realpathSync(transcriptDir)
  const rootPrefix = rootReal.endsWith(sep) ? rootReal : `${rootReal}${sep}`
  const seen = new Set<string>()
  const loaded: LoadedTranscriptFile[] = []

  for (const raw of fileNames) {
    const fileName = validateDeclaredName(raw)
    if (seen.has(fileName)) {
      throw new Error(`Duplicate transcript filename "${fileName}" in ${transcriptDir}`)
    }
    seen.add(fileName)

    const candidate = resolve(rootReal, fileName)
    if (!candidate.startsWith(rootPrefix)) {
      throw new Error(`Transcript path "${raw}" escapes base directory ${transcriptDir}`)
    }
    if (!existsSync(candidate)) {
      throw new Error(`Declared transcript file not found: ${fileName} (in ${transcriptDir})`)
    }
    const targetReal = realpathSync(candidate)
    if (!targetReal.startsWith(rootPrefix)) {
      throw new Error(
        `Transcript symlink "${fileName}" resolves outside base directory ${transcriptDir}`,
      )
    }
    const stat = statSync(targetReal)
    if (!stat.isFile()) {
      throw new Error(`Declared transcript path is not a regular file: ${fileName}`)
    }

    const text = readFileSync(targetReal, 'utf8')
    const input = { text, fileName }
    if (!reader.detect(input)) {
      if (strict) {
        throw new Error(
          `Unrecognized transcript format for declared file "${fileName}" in ${transcriptDir}`,
        )
      }
      continue
    }
    const session = reader.read(input)
    loaded.push({ fileName, path: targetReal, text, session })
  }

  return loaded
}

/**
 * Prepares explicitly loaded transcript files (from {@link readTranscriptFiles})
 * for static publication without ever sweeping undeclared files from disk.
 *
 * Validates every derived `outputName` against traversal, absolute paths,
 * backslashes, NUL bytes, and `.`/`..` segments, and rejects duplicate output
 * names (both exact and case-insensitive collisions) loudly so two declared
 * transcripts can never silently overwrite one another.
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
        session: file.session,
      }),
    )
  }

  return Object.freeze(artifacts)
}
