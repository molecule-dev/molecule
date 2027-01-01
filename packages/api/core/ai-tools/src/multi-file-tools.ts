/**
 * Typed multi-file write and edit tools (`write_files` and `edit_files`).
 *
 * Delegates every child file operation to the host's singular `write_file` and
 * `edit_file` tools so authorization, path/symlink guards, redaction, hooks,
 * ownership checks, write tracking, and verification invalidation stay 100%
 * identical between singular and batched calls.
 *
 * @module
 */

import { posix } from 'path'

import type { AITool, JSONSchema } from '@molecule/api-ai'

import type {
  EditReplacementFailure,
  EditReplacementFailureReason,
  LineRange,
} from './edit-excerpt.js'
import { normalizeEditReplacement, normalizeExpectedRevision } from './input-normalizer.js'

/** Maximum number of file entries allowed in a single `write_files` or `edit_files` call. */
export const MAX_BATCH_WRITE_FILES = 8

/** Maximum aggregate text payload (characters) allowed across all files in one batch call. */
export const MAX_BATCH_WRITE_CHARS = 512_000

/** One file creation or overwrite inside a `write_files` call. */
export interface WriteFileEntry {
  path: string
  content: string
  intentional_redaction_placeholder?: boolean
}

/** Input shape for the `write_files` tool. */
export interface WriteFilesInput {
  files: WriteFileEntry[]
}

/** One search-and-replace operation inside an `edit_files` entry. */
export interface EditFileReplacement {
  old_string: string
  new_string: string
  replace_all?: boolean
}

/** One file's ordered, atomic replacements inside an `edit_files` call. */
export interface EditFileEntry {
  path: string
  replacements: EditFileReplacement[]
  expected_revision?: string
  intentional_redaction_placeholder?: boolean
}

/** Input shape for the `edit_files` tool. */
export interface EditFilesInput {
  files: EditFileEntry[]
}

/** Machine-readable failure details for one file entry in a multi-file batch. */
export interface FileOperationError {
  code: string
  message: string
  replacementIndex?: number
  reason?: EditReplacementFailureReason
  matchCount?: number
  matchLines?: number[]
  actualLineRange?: LineRange
  actualSnippet?: string
  shiftedByReplacementIndex?: number
  expectedRevision?: string
  actualRevision?: string
  failures?: EditReplacementFailure[]
}

/** Per-file attribution returned by `write_files` and `edit_files`. */
export interface FileOperationResult {
  index: number
  path: string
  status: 'applied' | 'failed' | 'blocked' | 'skipped'
  lines?: number
  revision?: string
  formatted?: boolean
  excerpt?: string
  alreadyApplied?: boolean
  replacementsApplied?: number
  syntaxError?: string
  notes?: Record<string, unknown>
  error?: FileOperationError
}

/** Aggregate result returned by `write_files` and `edit_files`. */
export interface MultiFileBatchResult {
  ok: boolean
  applied: number
  failed: number
  blocked: number
  skipped: number
  results: FileOperationResult[]
}

/** Prospective write entry handed to a host's settled-write batch coordinator. */
export interface MultiFileBatchTarget {
  path: string
  text: string
}

/** Host dependencies for composing `write_files` and `edit_files` over wrapped singular tools. */
export interface MultiFileToolsOptions {
  /** Wrapped singular `write_file` tool (receives every child write). */
  writeFile?: Pick<AITool, 'execute'>
  /** Wrapped singular `edit_file` tool (receives every child edit). */
  editFile?: Pick<AITool, 'execute'>
  /** Project root used to canonicalize relative file paths. Default: `/workspace`. */
  projectRoot?: string
  /** Optional custom path canonicalizer (defaults to POSIX resolution under `projectRoot`). */
  canonicalizePath?: (rawPath: string) => string
  /**
   * Optional predicate marking startup/config barrier paths (for example `package.json`,
   * `server.ts`, or `bonds/index.ts`) that must execute sequentially without racing sibling files.
   */
  isBarrierPath?: (canonicalPath: string) => boolean
  /**
   * Optional batch coordinator (such as `withSettledWriteBatch`) that exposes all prospective
   * file writes to sibling import/type checks and runs settled checks once per batch.
   */
  runBatch?: <T>(
    targets: readonly MultiFileBatchTarget[],
    start: () => Map<string, Promise<T>>,
  ) => Map<string, Promise<T>>
  /** Optional abort signal checked before launching each file operation. */
  getSignal?: () => AbortSignal | undefined
  /** Maximum files per batch (clamped to `1..MAX_BATCH_WRITE_FILES`). */
  maxFiles?: number
  /** Maximum aggregate text characters per batch. */
  maxChars?: number
}

/** JSON schemas for `write_files` and `edit_files`. */
export const MULTI_FILE_TOOL_SCHEMAS: {
  readonly write_files: { name: 'write_files'; description: string; parameters: JSONSchema }
  readonly edit_files: { name: 'edit_files'; description: string; parameters: JSONSchema }
} = {
  write_files: {
    name: 'write_files',
    description:
      'Preferred tool for creating or overwriting 2 to 8 independent files in one call (use ' +
      '`write_file` for a single file). Example: ' +
      '`{"files":[{"path":"src/a.ts","content":"..."},{"path":"src/b.ts","content":"..."}]}`. ' +
      'Independent calls go in ONE response: emit `write_files` alongside unrelated file reads, ' +
      'package lookups, or non-conflicting edits in the same reply. ' +
      'Distinct paths run concurrently with per-file results and partial-failure isolation; ' +
      'duplicate canonical paths run sequentially in order and stop on error.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        files: {
          type: 'array',
          minItems: 1,
          maxItems: MAX_BATCH_WRITE_FILES,
          description:
            '1 to 8 files to write in one call, e.g. ' +
            '`[{"path":"src/a.ts","content":"..."},{"path":"src/b.ts","content":"..."}]`.',
          items: {
            type: 'object',
            additionalProperties: false,
            properties: {
              path: {
                type: 'string',
                description: 'Target file path (relative or absolute).',
              },
              content: {
                type: 'string',
                description: 'Full file content to write.',
              },
              intentional_redaction_placeholder: {
                type: 'boolean',
                description:
                  'Set true only when intentionally authoring a literal [REDACTED] placeholder.',
              },
            },
            required: ['path', 'content'],
          },
        },
      },
      required: ['files'],
    },
  },
  edit_files: {
    name: 'edit_files',
    description:
      'Preferred tool for targeted search-and-replace edits across 2 to 8 independent files in ' +
      'one call (use `edit_file` for a single file). Example: ' +
      '`{"files":[{"path":"src/a.ts","replacements":[{"old_string":"a","new_string":"b"}]},' +
      '{"path":"src/b.ts","replacements":[{"old_string":"x","new_string":"y"}]}]}`. ' +
      'Independent calls go in ONE response: emit `edit_files` alongside unrelated file reads, ' +
      'package lookups, or non-conflicting writes in the same reply. ' +
      'Each file applies its `replacements` atomically in order; distinct paths run concurrently ' +
      'with partial-failure isolation, and duplicate canonical paths run sequentially and skip ' +
      'later entries after a failure or refusal.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        files: {
          type: 'array',
          minItems: 1,
          maxItems: MAX_BATCH_WRITE_FILES,
          description:
            '1 to 8 file edit entries in one call, e.g. ' +
            '`[{"path":"src/a.ts","replacements":[{"old_string":"old","new_string":"new"}]},' +
            '{"path":"src/b.ts","replacements":[{"old_string":"x","new_string":"y"}]}]`.',
          items: {
            type: 'object',
            additionalProperties: false,
            properties: {
              path: {
                type: 'string',
                description: 'Target file path (relative or absolute).',
              },
              replacements: {
                type: 'array',
                minItems: 1,
                description: 'Non-empty ordered replacements applied atomically to this file.',
                items: {
                  type: 'object',
                  additionalProperties: false,
                  properties: {
                    old_string: {
                      type: 'string',
                      description: 'Exact string to find.',
                    },
                    new_string: {
                      type: 'string',
                      description: 'Replacement string.',
                    },
                    replace_all: {
                      type: 'boolean',
                      description: 'Replace every occurrence of old_string (default false).',
                    },
                  },
                  required: ['old_string', 'new_string'],
                },
              },
              expected_revision: {
                type: 'string',
                description:
                  'Optional content revision hash from a prior read/write/edit; rejects stale edits without writing when disk has changed.',
              },
              intentional_redaction_placeholder: {
                type: 'boolean',
                description:
                  'Set true only when intentionally authoring a literal [REDACTED] placeholder.',
              },
            },
            required: ['path', 'replacements'],
          },
        },
      },
      required: ['files'],
    },
  },
}

const WRITE_FILES_SCHEMA_EXAMPLE =
  '{"files":[{"path":"src/a.ts","content":"..."},{"path":"src/b.ts","content":"..."}]}'
const EDIT_FILES_SCHEMA_EXAMPLE =
  '{"files":[{"path":"src/a.ts","replacements":[{"old_string":"old","new_string":"new"}]},{"path":"src/b.ts","replacements":[{"old_string":"x","new_string":"y"}]}]}'

const WRITE_TOP_KEYS = new Set(['files'])
const WRITE_SINGLE_TOP_KEYS = new Set(['path', 'content'])
const EDIT_SINGLE_TOP_KEYS = new Set([
  'path',
  'replacements',
  'old_string',
  'oldString',
  'new_string',
  'newString',
  'replacement',
  'replace_all',
  'replaceAll',
  'expected_revision',
  'expectedRevision',
])
const WRITE_ENTRY_KEYS = new Set(['path', 'content', 'intentional_redaction_placeholder'])
const EDIT_ENTRY_KEYS = new Set([
  'path',
  'replacements',
  'expected_revision',
  'expectedRevision',
  'intentional_redaction_placeholder',
])
const EDIT_MISPLACED_ENTRY_KEYS = new Set([
  'old_string',
  'oldString',
  'new_string',
  'newString',
  'replacement',
  'replace_all',
  'replaceAll',
])
const REPLACEMENT_KEYS = new Set(['old_string', 'new_string', 'replace_all'])
const VALID_FAILURE_REASONS = new Set<EditReplacementFailureReason>([
  'not_found',
  'ambiguous',
  'invalid_replacement',
  'redaction_blocked',
  'stale_revision',
])

/**
 * Type-safe parser for a 1-based inclusive line range object.
 *
 * @param value - Untrusted value from a child tool result.
 * @returns Validated `LineRange` or `undefined`.
 */
function parseLineRange(value: unknown): LineRange | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const obj = value as Record<string, unknown>
  if (
    typeof obj.start === 'number' &&
    Number.isInteger(obj.start) &&
    obj.start >= 1 &&
    typeof obj.end === 'number' &&
    Number.isInteger(obj.end) &&
    obj.end >= obj.start
  ) {
    return { start: obj.start, end: obj.end }
  }
  return undefined
}

/**
 * Type-safe parser for an array of 1-based line numbers.
 *
 * @param value - Untrusted value from a child tool result.
 * @returns Validated non-empty number array or `undefined`.
 */
function parseLineNumbers(value: unknown): number[] | undefined {
  if (!Array.isArray(value) || value.length === 0) return undefined
  const nums = value.filter(
    (n): n is number => typeof n === 'number' && Number.isInteger(n) && n >= 1,
  )
  return nums.length > 0 ? nums : undefined
}

/**
 * Type-safe parser for a structured `EditReplacementFailureReason`.
 *
 * @param value - Untrusted value from a child tool result.
 * @returns Validated failure reason or `undefined`.
 */
function parseFailureReason(value: unknown): EditReplacementFailureReason | undefined {
  return typeof value === 'string' &&
    VALID_FAILURE_REASONS.has(value as EditReplacementFailureReason)
    ? (value as EditReplacementFailureReason)
    : undefined
}

/**
 * Type-safe parser for structured per-replacement failures returned by `edit_file`.
 *
 * @param value - Untrusted `failures` field from a child tool result.
 * @returns Validated non-empty array of `EditReplacementFailure` entries or `undefined`.
 */
function parseStructuredFailures(value: unknown): EditReplacementFailure[] | undefined {
  if (!Array.isArray(value) || value.length === 0) return undefined
  const parsed: EditReplacementFailure[] = []
  for (const item of value) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue
    const obj = item as Record<string, unknown>
    const reason = parseFailureReason(obj.reason)
    if (
      typeof obj.replacementIndex !== 'number' ||
      !Number.isInteger(obj.replacementIndex) ||
      obj.replacementIndex < 0 ||
      !reason ||
      typeof obj.message !== 'string'
    ) {
      continue
    }
    const matchLines = parseLineNumbers(obj.matchLines)
    const actualLineRange = parseLineRange(obj.actualLineRange)
    parsed.push({
      replacementIndex: obj.replacementIndex,
      reason,
      message: obj.message,
      ...(typeof obj.matchCount === 'number' &&
      Number.isInteger(obj.matchCount) &&
      obj.matchCount >= 0
        ? { matchCount: obj.matchCount }
        : {}),
      ...(matchLines ? { matchLines } : {}),
      ...(actualLineRange ? { actualLineRange } : {}),
      ...(typeof obj.actualSnippet === 'string' && obj.actualSnippet
        ? { actualSnippet: obj.actualSnippet }
        : {}),
      ...(typeof obj.shiftedByReplacementIndex === 'number' &&
      Number.isInteger(obj.shiftedByReplacementIndex) &&
      obj.shiftedByReplacementIndex >= 0
        ? { shiftedByReplacementIndex: obj.shiftedByReplacementIndex }
        : {}),
    })
  }
  return parsed.length > 0 ? parsed : undefined
}

/**
 * Returns the first unexpected property name on an object, or `null` when all keys are allowed.
 *
 * @param obj - Plain object to inspect.
 * @param allowed - Allowed property names.
 * @returns Unexpected property name or `null`.
 */
function findUnexpectedKey(
  obj: Record<string, unknown>,
  allowed: ReadonlySet<string>,
): string | null {
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) return key
  }
  return null
}

/**
 * Normalizes a file path to a canonical POSIX path anchored at `projectRoot`.
 *
 * @param rawPath - Raw path supplied by the caller.
 * @param projectRoot - Project root for relative paths.
 * @returns Normalized canonical path.
 */
export function defaultCanonicalizePath(rawPath: string, projectRoot = '/workspace'): string {
  const trimmed = rawPath.trim()
  if (!trimmed) return ''
  const normalizedRoot = posix.normalize(projectRoot || '/workspace')
  return trimmed.startsWith('/') ? posix.normalize(trimmed) : posix.resolve(normalizedRoot, trimmed)
}

/**
 * Extracts a 0-based failing replacement index from an `edit_file` error string when present.
 *
 * @param message - Error message returned by `edit_file`.
 * @returns 0-based replacement index, or `undefined`.
 */
function extractReplacementIndex(message: string): number | undefined {
  const match = /\breplacement\s*#?\s*(\d+)\b/i.exec(message)
  if (!match) return undefined
  const oneBased = Number(match[1])
  return Number.isInteger(oneBased) && oneBased >= 1 ? oneBased - 1 : undefined
}

/**
 * Determines whether a child tool result represents a policy/guard block rather than an I/O failure.
 *
 * @param raw - Raw result returned by a wrapped `write_file` or `edit_file` tool.
 * @param message - Extracted error message.
 * @returns True when the child call was blocked or refused by a guard/hook.
 */
function isBlockedOutcome(raw: Record<string, unknown>, message: string): boolean {
  if (raw.blocked === true || raw.held === true || raw.refused === true) return true
  return /\b(?:refused|blocked|not allowed|access denied|outside (?:the )?(?:project|workspace)|outside it|escapes? (?:the )?(?:project|workspace)|permission denied|placeholder|guard|hold)\b/i.test(
    message,
  )
}

/**
 * Collects host-attached advisory/note metadata (e.g. `note`, `hint`, `unusedNote`,
 * `apiRestartNote`, `deferredNotes`) so wrapping a singular write tool never drops host notes.
 *
 * @param obj - Raw result object returned by the singular tool.
 * @returns Non-empty record of annotation fields, or `undefined`.
 */
function extractHostNotes(obj: Record<string, unknown>): Record<string, unknown> | undefined {
  const collected: Record<string, unknown> = {}
  let found = false
  for (const [key, value] of Object.entries(obj)) {
    if (value === undefined || value === null || value === '') continue
    if (
      key === 'note' ||
      key === 'notes' ||
      key === 'hint' ||
      key === 'warning' ||
      key === 'warnings' ||
      key === 'advisory' ||
      key === '_platformNote' ||
      /(?:Note|Notes)$/.test(key)
    ) {
      collected[key] = value
      found = true
    }
  }
  return found ? collected : undefined
}

/**
 * Maps a raw singular `write_file` or `edit_file` return payload to a `FileOperationResult`.
 *
 * @param index - 0-based entry index in the batch.
 * @param path - Caller-supplied path string.
 * @param raw - Raw result object returned by the singular tool.
 * @returns Normalized per-file operation result.
 */
function normalizeChildResult(index: number, path: string, raw: unknown): FileOperationResult {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return {
      index,
      path,
      status: 'failed',
      error: { code: 'INVALID_RESULT', message: 'Underlying file tool returned an empty result.' },
    }
  }
  const obj = raw as Record<string, unknown>
  const hostNotes = extractHostNotes(obj)
  const revision = typeof obj.revision === 'string' && obj.revision ? obj.revision : undefined
  if (typeof obj.error === 'string' && obj.error.length > 0) {
    const blocked = isBlockedOutcome(obj, obj.error)
    const structuredFailures = parseStructuredFailures(obj.failures)
    const structuredIdx =
      typeof obj.replacementIndex === 'number' &&
      Number.isInteger(obj.replacementIndex) &&
      obj.replacementIndex >= 0
        ? obj.replacementIndex
        : structuredFailures?.[0]?.replacementIndex
    const replacementIndex =
      structuredIdx !== undefined ? structuredIdx : extractReplacementIndex(obj.error)
    const reason = parseFailureReason(obj.reason) ?? structuredFailures?.[0]?.reason
    const matchCount =
      typeof obj.matchCount === 'number' && Number.isInteger(obj.matchCount) && obj.matchCount >= 0
        ? obj.matchCount
        : structuredFailures?.[0]?.matchCount
    const matchLines = parseLineNumbers(obj.matchLines) ?? structuredFailures?.[0]?.matchLines
    const actualLineRange =
      parseLineRange(obj.actualLineRange) ?? structuredFailures?.[0]?.actualLineRange
    const actualSnippet =
      typeof obj.actualSnippet === 'string' && obj.actualSnippet
        ? obj.actualSnippet
        : structuredFailures?.[0]?.actualSnippet
    const shiftedByReplacementIndex =
      typeof obj.shiftedByReplacementIndex === 'number' &&
      Number.isInteger(obj.shiftedByReplacementIndex) &&
      obj.shiftedByReplacementIndex >= 0
        ? obj.shiftedByReplacementIndex
        : structuredFailures?.[0]?.shiftedByReplacementIndex
    const expectedRevision =
      typeof obj.expectedRevision === 'string' && obj.expectedRevision
        ? obj.expectedRevision
        : undefined
    const actualRevision =
      typeof obj.actualRevision === 'string' && obj.actualRevision ? obj.actualRevision : undefined
    const code =
      typeof obj.code === 'string' && obj.code
        ? obj.code
        : blocked
          ? 'BLOCKED'
          : reason === 'stale_revision'
            ? 'STALE_REVISION'
            : reason === 'ambiguous'
              ? 'AMBIGUOUS_MATCH'
              : replacementIndex !== undefined
                ? 'REPLACEMENT_FAILED'
                : 'OPERATION_FAILED'
    return {
      index,
      path,
      status: blocked ? 'blocked' : 'failed',
      ...(revision ? { revision } : {}),
      ...(hostNotes ? { notes: hostNotes } : {}),
      error: {
        code,
        message: obj.error,
        ...(replacementIndex !== undefined ? { replacementIndex } : {}),
        ...(reason ? { reason } : {}),
        ...(matchCount !== undefined ? { matchCount } : {}),
        ...(matchLines ? { matchLines } : {}),
        ...(actualLineRange ? { actualLineRange } : {}),
        ...(actualSnippet ? { actualSnippet } : {}),
        ...(shiftedByReplacementIndex !== undefined ? { shiftedByReplacementIndex } : {}),
        ...(expectedRevision ? { expectedRevision } : {}),
        ...(actualRevision ? { actualRevision } : {}),
        ...(structuredFailures ? { failures: structuredFailures } : {}),
      },
    }
  }
  if (
    obj.blocked === true ||
    obj.held === true ||
    obj.refused === true ||
    obj.status === 'not_run'
  ) {
    const message =
      typeof obj.message === 'string' && obj.message
        ? obj.message
        : typeof obj.note === 'string' && obj.note
          ? obj.note
          : typeof obj.hint === 'string' && obj.hint
            ? obj.hint
            : 'File operation was blocked by a safety guard.'
    return {
      index,
      path,
      status: 'blocked',
      ...(revision ? { revision } : {}),
      ...(hostNotes ? { notes: hostNotes } : {}),
      error: { code: 'BLOCKED', message },
    }
  }
  if (obj.ok === false) {
    const message =
      typeof obj.message === 'string' && obj.message
        ? obj.message
        : 'File operation reported ok=false.'
    return {
      index,
      path,
      status: 'failed',
      ...(revision ? { revision } : {}),
      ...(hostNotes ? { notes: hostNotes } : {}),
      error: { code: 'OPERATION_FAILED', message },
    }
  }
  const lines =
    typeof obj.totalLines === 'number'
      ? obj.totalLines
      : typeof obj.lines === 'number'
        ? obj.lines
        : undefined
  return {
    index,
    path,
    status: 'applied',
    ...(lines !== undefined ? { lines } : {}),
    ...(revision ? { revision } : {}),
    ...(obj.formatted === true ? { formatted: true } : {}),
    ...(typeof obj.excerpt === 'string' ? { excerpt: obj.excerpt } : {}),
    ...(typeof obj.alreadyApplied === 'boolean' ? { alreadyApplied: obj.alreadyApplied } : {}),
    ...(typeof obj.replacementsApplied === 'number'
      ? { replacementsApplied: obj.replacementsApplied }
      : {}),
    ...(typeof obj.syntaxError === 'string' ? { syntaxError: obj.syntaxError } : {}),
    ...(hostNotes ? { notes: hostNotes } : {}),
  }
}

/**
 * Summarizes per-file results into a `MultiFileBatchResult`.
 *
 * @param results - Results ordered by original input index.
 * @returns Aggregate counts and ordered results.
 */
function summarizeBatch(results: FileOperationResult[]): MultiFileBatchResult {
  let applied = 0
  let failed = 0
  let blocked = 0
  let skipped = 0
  for (const r of results) {
    if (r.status === 'applied') applied++
    else if (r.status === 'blocked') blocked++
    else if (r.status === 'skipped') skipped++
    else failed++
  }
  return {
    ok: failed === 0 && blocked === 0 && skipped === 0 && applied > 0,
    applied,
    failed,
    blocked,
    skipped,
    results,
  }
}

interface ScheduledBatchItem<TInput> {
  index: number
  path: string
  canonical: string
  barrier: boolean
  payload: TInput
  prospectiveText: string
}

/**
 * Executes validated batch items with same-path serialization, barrier isolation,
 * concurrent distinct-path execution, abort handling, and settled-batch coordination.
 *
 * @param items - Validated batch items in original index order.
 * @param executeOne - Runs a single child operation through the wrapped singular tool.
 * @param options - Optional batch coordinator and abort signal getter.
 * @returns Aggregate multi-file batch result.
 */
async function executeScheduledItems<TInput>(
  items: readonly ScheduledBatchItem<TInput>[],
  executeOne: (item: ScheduledBatchItem<TInput>) => Promise<FileOperationResult>,
  options: Pick<MultiFileToolsOptions, 'runBatch' | 'getSignal'>,
): Promise<MultiFileBatchResult> {
  const results = new Array<FileOperationResult>(items.length)
  const failedCanonicalPaths = new Set<string>()

  const runSingleChecked = async (
    item: ScheduledBatchItem<TInput>,
  ): Promise<FileOperationResult> => {
    if (options.getSignal?.()?.aborted) {
      return {
        index: item.index,
        path: item.path,
        status: 'skipped',
        error: {
          code: 'CANCELLED',
          message: 'Batch execution was cancelled before this file ran.',
        },
      }
    }
    if (failedCanonicalPaths.has(item.canonical)) {
      return {
        index: item.index,
        path: item.path,
        status: 'skipped',
        error: {
          code: 'PRIOR_PATH_FAILURE',
          message: `Skipped because an earlier operation on "${item.path}" failed or was blocked.`,
        },
      }
    }
    try {
      const outcome = await executeOne(item)
      if (outcome.status !== 'applied') {
        failedCanonicalPaths.add(item.canonical)
      }
      return outcome
    } catch (error) {
      failedCanonicalPaths.add(item.canonical)
      const message = error instanceof Error ? error.message : String(error)
      return {
        index: item.index,
        path: item.path,
        status: 'failed',
        error: { code: 'THROWN_ERROR', message },
      }
    }
  }

  // Partition into contiguous waves separated by barrier entries so barrier paths
  // (e.g. startup/config files) run sequentially without racing sibling files.
  const waves: Array<{ barrier: boolean; items: ScheduledBatchItem<TInput>[] }> = []
  for (const item of items) {
    if (item.barrier) {
      waves.push({ barrier: true, items: [item] })
    } else {
      const last = waves[waves.length - 1]
      if (last && !last.barrier) last.items.push(item)
      else waves.push({ barrier: false, items: [item] })
    }
  }

  for (const wave of waves) {
    if (wave.barrier) {
      const item = wave.items[0]!
      const targets: MultiFileBatchTarget[] = [{ path: item.canonical, text: item.prospectiveText }]
      if (options.runBatch) {
        const started = options.runBatch(targets, () => {
          const map = new Map<string, Promise<FileOperationResult>>()
          map.set(String(item.index), runSingleChecked(item))
          return map
        })
        results[item.index] = await started.get(String(item.index))!
      } else {
        results[item.index] = await runSingleChecked(item)
      }
      continue
    }

    // Group non-barrier items by canonical path; distinct paths run concurrently,
    // while same-path operations serialize in original index order.
    const groups = new Map<string, ScheduledBatchItem<TInput>[]>()
    for (const item of wave.items) {
      const list = groups.get(item.canonical) ?? []
      list.push(item)
      groups.set(item.canonical, list)
    }

    const targets: MultiFileBatchTarget[] = wave.items.map((item) => ({
      path: item.canonical,
      text: item.prospectiveText,
    }))

    const startWave = (): Map<string, Promise<FileOperationResult[]>> => {
      const map = new Map<string, Promise<FileOperationResult[]>>()
      for (const [canonical, group] of groups) {
        map.set(
          canonical,
          (async () => {
            const groupOutcomes: FileOperationResult[] = []
            for (const item of group) {
              const outcome = await runSingleChecked(item)
              results[item.index] = outcome
              groupOutcomes.push(outcome)
            }
            return groupOutcomes
          })(),
        )
      }
      return map
    }

    const running = options.runBatch ? options.runBatch(targets, startWave) : startWave()
    await Promise.allSettled([...running.values()])
  }

  return summarizeBatch(results)
}

/**
 * Builds the typed `write_files` and `edit_files` tools composed over the host's
 * wrapped `write_file` and `edit_file` tools.
 *
 * @param options - Host tools, canonicalizer, optional barrier/batch coordinator, and limits.
 * @returns Available multi-file tools (`write_files` when `writeFile` is provided,
 *   `edit_files` when `editFile` is provided).
 */
export function createMultiFileTools(options: MultiFileToolsOptions): AITool[] {
  const projectRoot = options.projectRoot ?? '/workspace'
  const canonicalize =
    options.canonicalizePath ?? ((rawPath: string) => defaultCanonicalizePath(rawPath, projectRoot))
  const maxFiles = Math.max(
    1,
    Math.min(MAX_BATCH_WRITE_FILES, options.maxFiles ?? MAX_BATCH_WRITE_FILES),
  )
  const maxChars = Math.max(1, options.maxChars ?? MAX_BATCH_WRITE_CHARS)
  const isBarrier = options.isBarrierPath ?? (() => false)
  const tools: AITool[] = []

  if (options.writeFile) {
    const writeFileTool = options.writeFile
    tools.push({
      name: MULTI_FILE_TOOL_SCHEMAS.write_files.name,
      description: MULTI_FILE_TOOL_SCHEMAS.write_files.description,
      parameters: MULTI_FILE_TOOL_SCHEMAS.write_files.parameters,
      async execute(rawInput: unknown) {
        if (!rawInput || typeof rawInput !== 'object' || Array.isArray(rawInput)) {
          return {
            error: `write_files input must be an object with a "files" array, for example ${WRITE_FILES_SCHEMA_EXAMPLE}.`,
          }
        }
        const obj = rawInput as Record<string, unknown>
        const extraTop = findUnexpectedKey(obj, WRITE_TOP_KEYS)
        if (extraTop) {
          if (WRITE_SINGLE_TOP_KEYS.has(extraTop)) {
            return {
              error:
                `write_files received unexpected top-level property "${extraTop}". ` +
                `Only "files" is allowed at the top level: nest "path" and "content" inside each entry of "files", ` +
                `for example ${WRITE_FILES_SCHEMA_EXAMPLE} (or call write_file for a single file).`,
            }
          }
          return {
            error: `write_files received unexpected property "${extraTop}". Only "files" is allowed: ${WRITE_FILES_SCHEMA_EXAMPLE}.`,
          }
        }
        if (!Array.isArray(obj.files) || obj.files.length === 0) {
          return {
            error: `write_files requires "files" to be an array of 1 to ${maxFiles} entries, for example ${WRITE_FILES_SCHEMA_EXAMPLE}.`,
          }
        }
        if (obj.files.length > maxFiles) {
          return {
            error: `write_files accepts at most ${maxFiles} files per call (received ${obj.files.length}). Split into smaller batches.`,
          }
        }

        const scheduled: ScheduledBatchItem<WriteFileEntry>[] = []
        let totalChars = 0
        for (let index = 0; index < obj.files.length; index++) {
          const rawEntry = obj.files[index]
          if (!rawEntry || typeof rawEntry !== 'object' || Array.isArray(rawEntry)) {
            return {
              error: `write_files.files[${index}] must be an object with "path" and "content".`,
            }
          }
          const entryObj = rawEntry as Record<string, unknown>
          const extraKey = findUnexpectedKey(entryObj, WRITE_ENTRY_KEYS)
          if (extraKey) {
            return {
              error: `write_files.files[${index}] received unexpected property "${extraKey}".`,
            }
          }
          if (typeof entryObj.path !== 'string' || !entryObj.path.trim()) {
            return { error: `write_files.files[${index}].path must be a non-empty string.` }
          }
          if (typeof entryObj.content !== 'string') {
            return { error: `write_files.files[${index}].content must be a string.` }
          }
          if (
            entryObj.intentional_redaction_placeholder !== undefined &&
            typeof entryObj.intentional_redaction_placeholder !== 'boolean'
          ) {
            return {
              error: `write_files.files[${index}].intentional_redaction_placeholder must be a boolean.`,
            }
          }
          totalChars += entryObj.content.length
          if (totalChars > maxChars) {
            return {
              error: `write_files aggregate payload exceeds ${maxChars} characters. Split large writes into smaller batches.`,
            }
          }
          const canonical = canonicalize(entryObj.path)
          scheduled.push({
            index,
            path: entryObj.path,
            canonical,
            barrier: isBarrier(canonical),
            payload: {
              path: entryObj.path,
              content: entryObj.content,
              ...(entryObj.intentional_redaction_placeholder !== undefined
                ? { intentional_redaction_placeholder: entryObj.intentional_redaction_placeholder }
                : {}),
            },
            prospectiveText: entryObj.content,
          })
        }

        return executeScheduledItems(
          scheduled,
          async (item) => {
            const rawResult = await writeFileTool.execute(item.payload)
            return normalizeChildResult(item.index, item.path, rawResult)
          },
          options,
        )
      },
    })
  }

  if (options.editFile) {
    const editFileTool = options.editFile
    tools.push({
      name: MULTI_FILE_TOOL_SCHEMAS.edit_files.name,
      description: MULTI_FILE_TOOL_SCHEMAS.edit_files.description,
      parameters: MULTI_FILE_TOOL_SCHEMAS.edit_files.parameters,
      async execute(rawInput: unknown) {
        if (!rawInput || typeof rawInput !== 'object' || Array.isArray(rawInput)) {
          return {
            error: `edit_files input must be an object with a "files" array, for example ${EDIT_FILES_SCHEMA_EXAMPLE}.`,
          }
        }
        const obj = rawInput as Record<string, unknown>
        const extraTop = findUnexpectedKey(obj, WRITE_TOP_KEYS)
        if (extraTop) {
          if (EDIT_SINGLE_TOP_KEYS.has(extraTop)) {
            return {
              error:
                `edit_files received unexpected top-level property "${extraTop}". ` +
                `Only "files" is allowed at the top level: nest "path" and "replacements" inside each entry of "files", ` +
                `for example ${EDIT_FILES_SCHEMA_EXAMPLE} (or call edit_file for a single file).`,
            }
          }
          return {
            error: `edit_files received unexpected property "${extraTop}". Only "files" is allowed: ${EDIT_FILES_SCHEMA_EXAMPLE}.`,
          }
        }
        if (!Array.isArray(obj.files) || obj.files.length === 0) {
          return {
            error: `edit_files requires "files" to be an array of 1 to ${maxFiles} entries, for example ${EDIT_FILES_SCHEMA_EXAMPLE}.`,
          }
        }
        if (obj.files.length > maxFiles) {
          return {
            error: `edit_files accepts at most ${maxFiles} files per call (received ${obj.files.length}). Split into smaller batches.`,
          }
        }

        const scheduled: ScheduledBatchItem<EditFileEntry>[] = []
        let totalChars = 0
        for (let index = 0; index < obj.files.length; index++) {
          const rawEntry = obj.files[index]
          if (!rawEntry || typeof rawEntry !== 'object' || Array.isArray(rawEntry)) {
            return {
              error: `edit_files.files[${index}] must be an object with "path" and "replacements", for example ${EDIT_FILES_SCHEMA_EXAMPLE}.`,
            }
          }
          const entryObj = rawEntry as Record<string, unknown>
          const extraKey = findUnexpectedKey(entryObj, EDIT_ENTRY_KEYS)
          if (extraKey) {
            if (EDIT_MISPLACED_ENTRY_KEYS.has(extraKey)) {
              return {
                error:
                  `edit_files.files[${index}] received unexpected property "${extraKey}". ` +
                  `Put "path" and a "replacements" array on each entry of "files", and nest "old_string"/"new_string" inside "replacements", ` +
                  `for example ${EDIT_FILES_SCHEMA_EXAMPLE}.`,
              }
            }
            return {
              error: `edit_files.files[${index}] received unexpected property "${extraKey}".`,
            }
          }
          if (typeof entryObj.path !== 'string' || !entryObj.path.trim()) {
            return {
              error: `edit_files.files[${index}].path must be a non-empty string, for example ${EDIT_FILES_SCHEMA_EXAMPLE}.`,
            }
          }
          if (!Array.isArray(entryObj.replacements) || entryObj.replacements.length === 0) {
            return {
              error: `edit_files.files[${index}].replacements must be a non-empty array of {"old_string","new_string"} objects, for example ${EDIT_FILES_SCHEMA_EXAMPLE}.`,
            }
          }
          const expectedRevNorm = normalizeExpectedRevision(entryObj, `edit_files.files[${index}]`)
          if (!expectedRevNorm.ok) {
            return { error: expectedRevNorm.error }
          }
          const rawExpectedRevision = expectedRevNorm.value
          if (
            rawExpectedRevision !== undefined &&
            (typeof rawExpectedRevision !== 'string' || !rawExpectedRevision.trim())
          ) {
            return {
              error: `edit_files.files[${index}].expected_revision must be a non-empty string.`,
            }
          }
          if (
            entryObj.intentional_redaction_placeholder !== undefined &&
            typeof entryObj.intentional_redaction_placeholder !== 'boolean'
          ) {
            return {
              error: `edit_files.files[${index}].intentional_redaction_placeholder must be a boolean.`,
            }
          }

          const replacements: EditFileReplacement[] = []
          const replacementTexts: string[] = []
          for (let rIndex = 0; rIndex < entryObj.replacements.length; rIndex++) {
            const rawRep = entryObj.replacements[rIndex]
            if (!rawRep || typeof rawRep !== 'object' || Array.isArray(rawRep)) {
              return {
                error: `edit_files.files[${index}].replacements[${rIndex}] must be an object.`,
              }
            }
            const repObj = rawRep as Record<string, unknown>
            const normalized = normalizeEditReplacement(repObj, {
              label: `edit_files.files[${index}].replacements[${rIndex}]`,
            })
            if (!normalized.ok) {
              return { error: normalized.error }
            }
            const canonicalRep: Record<string, unknown> = {
              ...(normalized.old_string !== undefined ? { old_string: normalized.old_string } : {}),
              ...(normalized.new_string !== undefined ? { new_string: normalized.new_string } : {}),
              ...(normalized.replace_all !== undefined
                ? { replace_all: normalized.replace_all }
                : {}),
            }
            for (const key of normalized.extraKeys) {
              canonicalRep[key] = repObj[key]
            }
            const extraRepKey = findUnexpectedKey(canonicalRep, REPLACEMENT_KEYS)
            if (extraRepKey) {
              return {
                error: `edit_files.files[${index}].replacements[${rIndex}] received unexpected property "${extraRepKey}".`,
              }
            }
            if (typeof normalized.old_string !== 'string') {
              return {
                error: `edit_files.files[${index}].replacements[${rIndex}].old_string must be a string.`,
              }
            }
            if (typeof normalized.new_string !== 'string') {
              return {
                error: `edit_files.files[${index}].replacements[${rIndex}].new_string must be a string.`,
              }
            }
            if (
              normalized.replace_all !== undefined &&
              typeof normalized.replace_all !== 'boolean'
            ) {
              return {
                error: `edit_files.files[${index}].replacements[${rIndex}].replace_all must be a boolean.`,
              }
            }
            totalChars += normalized.old_string.length + normalized.new_string.length
            if (totalChars > maxChars) {
              return {
                error: `edit_files aggregate payload exceeds ${maxChars} characters. Split large edits into smaller batches.`,
              }
            }
            replacements.push({
              old_string: normalized.old_string,
              new_string: normalized.new_string,
              ...(normalized.replace_all !== undefined
                ? { replace_all: normalized.replace_all }
                : {}),
            })
            replacementTexts.push(normalized.new_string)
          }

          const canonical = canonicalize(entryObj.path)
          scheduled.push({
            index,
            path: entryObj.path,
            canonical,
            barrier: isBarrier(canonical),
            payload: {
              path: entryObj.path,
              replacements,
              ...(typeof rawExpectedRevision === 'string'
                ? { expected_revision: rawExpectedRevision.trim() }
                : {}),
              ...(entryObj.intentional_redaction_placeholder !== undefined
                ? { intentional_redaction_placeholder: entryObj.intentional_redaction_placeholder }
                : {}),
            },
            prospectiveText: replacementTexts.join('\n'),
          })
        }

        return executeScheduledItems(
          scheduled,
          async (item) => {
            const rawResult = await editFileTool.execute(item.payload)
            return normalizeChildResult(item.index, item.path, rawResult)
          },
          options,
        )
      },
    })
  }

  return tools
}
