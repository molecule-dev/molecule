/**
 * What `edit_file` / `write_file` hand back so the model can see the result of
 * a change without reading the file again, plus content revision hashing and
 * formatter-aware neighborhood diagnostics when an edit fails to match.
 *
 * @module
 */

import { createHash } from 'crypto'

/** Lines of unchanged context shown above and below each edited region. */
export const EDIT_EXCERPT_CONTEXT_LINES = 3

/** Most lines an edit excerpt shows in total, across all regions. */
export const EDIT_EXCERPT_MAX_LINES = 60

/** Longest single line an excerpt shows before cutting it (minified files). */
export const EDIT_EXCERPT_MAX_LINE_CHARS = 240

/** A `write_file` result echoes the file back only when it has at most this many lines. */
export const WRITE_ECHO_MAX_LINES = 40

/** Maximum character count for a full-file `write_file` echo. */
export const WRITE_ECHO_MAX_CHARS = 3000

/** Maximum Myers edit distance before falling back to a single coarse span. */
const MAX_LINE_DIFF_STEPS = 256

/** Maximum lines to expand upward or downward when completing a multi-line import statement. */
const MAX_IMPORT_EXPANSION_LINES = 12

/** Maximum lines to expand upward or downward when completing a wrapped parenthesized call. */
const MAX_CALL_EXPANSION_LINES = 8

/** Maximum lines shown in a failed-replacement neighborhood snippet. */
const MAX_NEIGHBORHOOD_LINES = 24

/** Structural punctuation whose adjacent whitespace is normalized during format matching. */
const FORMAT_PUNCT_GLUE = new Set(['(', ')', '[', ']', '{', '}', ',', ';', ':', '.'])

/** A half-open character range `[start, end)` in a string. */
export interface CharSpan {
  /** First changed character. */
  start: number
  /** One past the last changed character (equal to `start` for a pure deletion). */
  end: number
}

/** 1-based inclusive line range within a file. */
export interface LineRange {
  /** First 1-based line number (inclusive). */
  start: number
  /** Last 1-based line number (inclusive). */
  end: number
}

/** Machine-readable reason why one replacement failed to apply. */
export type EditReplacementFailureReason =
  'not_found' | 'ambiguous' | 'invalid_replacement' | 'redaction_blocked' | 'stale_revision'

/** Structured diagnostic for a single failed replacement in `edit_file` or `edit_files`. */
export interface EditReplacementFailure {
  /** 0-based index of the replacement inside the file's `replacements` array. */
  replacementIndex: number
  /** Why this replacement failed. */
  reason: EditReplacementFailureReason
  /** Concise model-facing explanation for this replacement. */
  message: string
  /** Number of matches found when `reason === 'ambiguous'` (or `0` when not found). */
  matchCount?: number
  /** 1-based line numbers where matches start. */
  matchLines?: number[]
  /** 1-based inclusive line range of `actualSnippet` on disk. */
  actualLineRange?: LineRange
  /** Exact numbered lines from disk around the matching neighborhood. */
  actualSnippet?: string
  /** 0-based index of an earlier replacement in the same batch that altered this target. */
  shiftedByReplacementIndex?: number
}

/** Result of locating a formatter-reordered import block on disk. */
export interface ImportBlockNeighborhood {
  /** Module specifiers matched on disk. */
  specifiers: string[]
  /** 1-based inclusive line range of the snippet on disk. */
  lineRange: LineRange
  /** Numbered lines from disk showing the actual import block. */
  snippet: string
}

/** Result of locating a format-normalized match neighborhood on disk. */
export interface FormattedMatchNeighborhood {
  /** Whether format-normalized matching found one unique region or multiple ambiguous regions. */
  kind: 'unique' | 'ambiguous'
  /** All matched 1-based line ranges on disk. */
  matches: LineRange[]
  /** 1-based inclusive line range of the primary snippet on disk. */
  lineRange: LineRange
  /** Numbered lines from disk covering the matching neighborhood(s). */
  snippet: string
}

/**
 * Short, deterministic content revision hash for exact UTF-8 file contents.
 * Any single-byte change (including formatter import sorting or line wrapping)
 * produces a different revision.
 *
 * @param content - The exact file text.
 * @returns 12-character lowercase hex revision identity.
 */
export function computeContentRevision(content: string): string {
  return createHash('sha256').update(content, 'utf8').digest('hex').slice(0, 12)
}

/**
 * Number of lines in a file, counted the way `read_file` counts them
 * (`split('\n').length`), so a line number from an excerpt is a valid
 * `read_file` offset. An empty file has 0 lines.
 *
 * @param content - The file text.
 * @returns The line count.
 */
export function countLines(content: string): number {
  return content === '' ? 0 : content.split('\n').length
}

/**
 * The region of `after` that differs from `before`, found by trimming the
 * common prefix and suffix. Exact for a single replacement, whatever matched it
 * (verbatim or whitespace-tolerant), which is how `edit_file` uses it.
 *
 * @param before - Text before the change.
 * @param after - Text after the change.
 * @returns The changed span in `after`, or null when the texts are equal.
 */
export function changedSpan(before: string, after: string): CharSpan | null {
  if (before === after) return null
  const max = Math.min(before.length, after.length)
  let prefix = 0
  while (prefix < max && before.charCodeAt(prefix) === after.charCodeAt(prefix)) prefix++
  let suffix = 0
  while (
    suffix < max - prefix &&
    before.charCodeAt(before.length - 1 - suffix) === after.charCodeAt(after.length - 1 - suffix)
  )
    suffix++
  return { start: prefix, end: after.length - suffix }
}

/**
 * Fold one more change into the spans already recorded, keeping every span
 * expressed in the coordinates of the NEWEST text. Spans after the change shift
 * by its length delta; spans it overlaps merge into it.
 *
 * @param spans - Spans recorded so far, in `before` coordinates.
 * @param before - Text before this change.
 * @param after - Text after this change.
 * @returns The spans in `after` coordinates, sorted by start.
 */
export function addChangeSpan(spans: CharSpan[], before: string, after: string): CharSpan[] {
  const change = changedSpan(before, after)
  if (!change) return spans
  // The change's extent in BEFORE coordinates: same start, and the same suffix.
  const beforeEnd = before.length - (after.length - change.end)
  const delta = after.length - before.length
  let merged: CharSpan = { ...change }
  const out: CharSpan[] = []
  for (const span of spans) {
    if (span.end < change.start) out.push(span)
    else if (span.start > beforeEnd) out.push({ start: span.start + delta, end: span.end + delta })
    else
      merged = {
        start: Math.min(merged.start, span.start),
        end: Math.max(merged.end, span.end > beforeEnd ? span.end + delta : change.end),
      }
  }
  out.push(merged)
  return out.sort((a, b) => a.start - b.start)
}

/**
 * The 1-based line a character offset falls on.
 *
 * @param lineStarts - Offset of the first character of each line.
 * @param offset - A character offset into the text.
 * @returns The line number, 1-based.
 */
function lineAt(lineStarts: number[], offset: number): number {
  let lo = 0
  let hi = lineStarts.length - 1
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1
    if (lineStarts[mid] <= offset) lo = mid
    else hi = mid - 1
  }
  return lo + 1
}

/**
 * Render numbered lines `from..to` (1-based, inclusive), cutting very long lines.
 *
 * @param lines - The file's lines.
 * @param from - First line to render.
 * @param to - Last line to render.
 * @returns One `N: text` row per line.
 */
function numbered(lines: string[], from: number, to: number): string[] {
  const rows: string[] = []
  for (let n = from; n <= to; n++) {
    const text = lines[n - 1] ?? ''
    rows.push(
      `${n}: ${
        text.length > EDIT_EXCERPT_MAX_LINE_CHARS
          ? `${text.slice(0, EDIT_EXCERPT_MAX_LINE_CHARS)}… (+${text.length - EDIT_EXCERPT_MAX_LINE_CHARS} chars)`
          : text
      }`,
    )
  }
  return rows
}

/**
 * The edited regions of a file as they now read — numbered, with a few lines of
 * context, capped at {@link EDIT_EXCERPT_MAX_LINES} in total. What does not fit
 * is named by line range so the model can `read_file` exactly that window.
 *
 * @param content - The file's text after the edit.
 * @param spans - Changed character spans in `content` (from {@link addChangeSpan}).
 * @returns The excerpt text, or an empty string when there is nothing to show.
 */
export function renderEditExcerpt(content: string, spans: CharSpan[]): string {
  if (spans.length === 0 || content === '') return ''
  const lines = content.split('\n')
  const lineStarts: number[] = [0]
  for (let i = 0; i < content.length; i++) if (content[i] === '\n') lineStarts.push(i + 1)

  // Line ranges with context, merged where they touch.
  const ranges: Array<{ from: number; to: number }> = []
  for (const span of spans) {
    const first = lineAt(lineStarts, span.start)
    const last = lineAt(lineStarts, Math.max(span.start, span.end - 1))
    const from = Math.max(1, first - EDIT_EXCERPT_CONTEXT_LINES)
    const to = Math.min(lines.length, last + EDIT_EXCERPT_CONTEXT_LINES)
    const prev = ranges[ranges.length - 1]
    if (prev && from <= prev.to + 1) prev.to = Math.max(prev.to, to)
    else ranges.push({ from, to })
  }

  let budget = EDIT_EXCERPT_MAX_LINES
  const rows: string[] = []
  const elided: string[] = []
  for (const { from, to } of ranges) {
    if (budget <= 0) {
      elided.push(from === to ? `${from}` : `${from}-${to}`)
      continue
    }
    if (rows.length > 0) rows.push('…')
    const size = to - from + 1
    if (size <= budget) {
      rows.push(...numbered(lines, from, to))
      budget -= size
      continue
    }
    // Too big for what is left: show its head and tail, name the middle.
    const head = Math.max(1, Math.ceil(budget / 2))
    const tail = Math.max(0, budget - head)
    rows.push(...numbered(lines, from, from + head - 1))
    const gapFrom = from + head
    const gapTo = to - tail
    rows.push(`… (lines ${gapFrom}-${gapTo} not shown)`)
    if (tail > 0) rows.push(...numbered(lines, gapTo + 1, to))
    budget = 0
  }
  if (elided.length > 0) {
    rows.push(`… (also edited, not shown: lines ${elided.join(', ')})`)
  }
  return rows.join('\n')
}

/**
 * A small file, numbered, for a `write_file` result, or null when the file is
 * too big to echo (the model has what it just wrote; only line numbers are new).
 *
 * @param content - The file's text as written.
 * @returns The numbered text, or null when the file is over the echo limits.
 */
export function renderSmallFile(content: string): string | null {
  const total = countLines(content)
  if (total === 0 || total > WRITE_ECHO_MAX_LINES || content.length > WRITE_ECHO_MAX_CHARS)
    return null
  return numbered(content.split('\n'), 1, total).join('\n')
}

/**
 * Character offset of the start of every line in `text` (0-indexed).
 *
 * @param text - Source text.
 * @returns Array of line-start character offsets.
 */
function lineStartsOf(text: string): number[] {
  const starts: number[] = [0]
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '\n') starts.push(i + 1)
  }
  return starts
}

/**
 * End character offset (before trailing `\n`) of a 0-based line index.
 *
 * @param lineStarts - Line start offsets from {@link lineStartsOf}.
 * @param totalLength - Full text length.
 * @param lineIndex - 0-based line index.
 * @returns Exclusive end character offset for that line.
 */
function lineEndOffset(lineStarts: number[], totalLength: number, lineIndex: number): number {
  return lineIndex + 1 < lineStarts.length ? lineStarts[lineIndex + 1]! - 1 : totalLength
}

/**
 * Discrete character spans in `after` for every changed hunk between `before` and `after`.
 * Unlike {@link changedSpan} (which collapses distant edits into one giant prefix/suffix span),
 * this keeps independent post-format changes (such as sorted imports near line 1 plus a wrapped
 * call near line 400) as separate compact spans so neither hides the other in an excerpt.
 *
 * @param before - Text before formatting or editing.
 * @param after - Text after formatting or editing.
 * @returns Sorted character spans in `after` coordinates.
 */
export function diffChangeSpans(before: string, after: string): CharSpan[] {
  if (before === after) return []
  if (after === '') return []
  if (before === '') return [{ start: 0, end: after.length }]

  const bLines = before.split('\n')
  const aLines = after.split('\n')
  const aStarts = lineStartsOf(after)

  let prefix = 0
  const minLen = Math.min(bLines.length, aLines.length)
  while (prefix < minLen && bLines[prefix] === aLines[prefix]) prefix++

  let suffix = 0
  while (
    suffix < minLen - prefix &&
    bLines[bLines.length - 1 - suffix] === aLines[aLines.length - 1 - suffix]
  ) {
    suffix++
  }

  const bMid = bLines.slice(prefix, bLines.length - suffix)
  const aMid = aLines.slice(prefix, aLines.length - suffix)
  const n = bMid.length
  const m = aMid.length

  if (n === 0 && m === 0) {
    const whole = changedSpan(before, after)
    return whole ? [whole] : []
  }
  if (n === 0) {
    const start = aStarts[prefix] ?? after.length
    const end = lineEndOffset(aStarts, after.length, prefix + m - 1)
    return [{ start, end }]
  }
  if (m === 0) {
    const pos = prefix < aStarts.length ? aStarts[prefix]! : after.length
    return [{ start: pos, end: pos }]
  }

  // Myers shortest edit script bounded by MAX_LINE_DIFF_STEPS so huge rewrites stay fast.
  const maxD = Math.min(MAX_LINE_DIFF_STEPS, n + m)
  const offset = maxD
  const v = new Int32Array(2 * maxD + 1)
  const trace: Int32Array[] = []
  let foundD = -1

  for (let d = 0; d <= maxD; d++) {
    trace.push(v.slice(offset - d, offset + d + 1))
    for (let k = -d; k <= d; k += 2) {
      let x: number
      if (k === -d || (k !== d && v[offset + k - 1]! < v[offset + k + 1]!)) {
        x = v[offset + k + 1]!
      } else {
        x = v[offset + k - 1]! + 1
      }
      let y = x - k
      while (x < n && y < m && bMid[x] === aMid[y]) {
        x++
        y++
      }
      v[offset + k] = x
      if (x >= n && y >= m) {
        foundD = d
        break
      }
    }
    if (foundD >= 0) break
  }

  if (foundD < 0) {
    const whole = changedSpan(before, after)
    return whole ? [whole] : []
  }

  const aChanged = new Array<boolean>(m).fill(false)
  const aDeleteAt = new Set<number>()
  let x = n
  let y = m

  for (let step = foundD; step >= 1; step--) {
    const prev = trace[step]!
    const k = x - y
    const prevK =
      k === -step || (k !== step && prev[k - 1 + step]! < prev[k + 1 + step]!) ? k + 1 : k - 1
    const prevX = prev[prevK + step]!
    const prevY = prevX - prevK
    if (prevK === k + 1) {
      if (prevY >= 0 && prevY < m) aChanged[prevY] = true
    } else {
      if (prevY >= 0 && prevY <= m) aDeleteAt.add(prevY)
    }
    x = prevX
    y = prevY
  }

  const spans: CharSpan[] = []
  let idx = 0
  while (idx < m) {
    if (aDeleteAt.has(idx) && !aChanged[idx] && (idx === 0 || !aChanged[idx - 1])) {
      const pos = aStarts[prefix + idx] ?? after.length
      spans.push({ start: pos, end: pos })
    }
    if (!aChanged[idx]) {
      idx++
      continue
    }
    const runStart = idx
    while (idx < m && aChanged[idx]) idx++
    const start = aStarts[prefix + runStart] ?? after.length
    const end = lineEndOffset(aStarts, after.length, prefix + idx - 1)
    spans.push({ start, end })
  }
  if (aDeleteAt.has(m) && (m === 0 || !aChanged[m - 1])) {
    const pos = prefix + m < aStarts.length ? aStarts[prefix + m]! : after.length
    spans.push({ start: pos, end: pos })
  }

  return spans
}

/**
 * Compute net and minimum parenthesis depth change across a single source line,
 * skipping quoted strings and `//` line comments.
 *
 * @param line - One source line.
 * @returns Minimum intermediate depth and final net depth.
 */
function scanLineParens(line: string): { minDelta: number; netDelta: number } {
  let depth = 0
  let minDelta = 0
  let quote: string | null = null
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!
    if (quote !== null) {
      if (ch === '\\') {
        i++
      } else if (ch === quote) {
        quote = null
      }
      continue
    }
    if (ch === '/' && line[i + 1] === '/') break
    if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch
      continue
    }
    if (ch === '(') {
      depth++
    } else if (ch === ')') {
      depth--
      if (depth < minDelta) minDelta = depth
    }
  }
  return { minDelta, netDelta: depth }
}

/**
 * Expand changed spans minimally so multi-line `import { ... } from '...'` declarations
 * and wrapped parenthesized calls are shown whole rather than sliced in half.
 *
 * @param content - Full file text.
 * @param spans - Changed spans in `content` coordinates.
 * @returns Expanded, merged, sorted spans in `content` coordinates.
 */
export function expandDeclarationSpans(content: string, spans: CharSpan[]): CharSpan[] {
  if (spans.length === 0 || content === '') return spans
  const lines = content.split('\n')
  const lineStarts = lineStartsOf(content)
  const expanded: CharSpan[] = []

  for (const span of spans) {
    let first = lineAt(lineStarts, span.start)
    let last = lineAt(lineStarts, Math.max(span.start, span.end - 1))

    // Expand upward/downward when inside a multi-line import statement.
    let insideImport = false
    for (let ln = first; ln <= last; ln++) {
      if (/^\s*import\b/.test(lines[ln - 1] ?? '')) {
        insideImport = true
        break
      }
    }
    if (!insideImport) {
      const upperBound = Math.max(1, first - MAX_IMPORT_EXPANSION_LINES)
      for (let ln = first - 1; ln >= upperBound; ln--) {
        const text = lines[ln - 1] ?? ''
        if (
          /\bfrom\s+['"]/.test(text) ||
          /^\s*(?:export|function|const|let|var|class)\b/.test(text)
        )
          break
        if (/^\s*import\b/.test(text) && text.includes('{') && !/\bfrom\s+['"]/.test(text)) {
          first = ln
          insideImport = true
          break
        }
      }
    }
    if (insideImport) {
      let hasUnclosedImport = false
      for (let ln = first; ln <= last; ln++) {
        const text = lines[ln - 1] ?? ''
        if (/^\s*import\b/.test(text) && text.includes('{') && !/\bfrom\s+['"]/.test(text)) {
          hasUnclosedImport = true
        } else if (/\bfrom\s+['"]/.test(text)) {
          hasUnclosedImport = false
        }
      }
      if (hasUnclosedImport) {
        const lowerBound = Math.min(lines.length, last + MAX_IMPORT_EXPANSION_LINES)
        for (let ln = last + 1; ln <= lowerBound; ln++) {
          const text = lines[ln - 1] ?? ''
          if (/\bfrom\s+['"]/.test(text)) {
            last = ln
            break
          }
          if (/^\s*(?:export|function|const|let|var|class|import)\b/.test(text)) break
        }
      }
    }

    // Expand upward/downward when a span slices an unbalanced parenthesized call.
    let depth = 0
    let minDepth = 0
    for (let ln = first; ln <= last; ln++) {
      const { minDelta, netDelta } = scanLineParens(lines[ln - 1] ?? '')
      if (depth + minDelta < minDepth) minDepth = depth + minDelta
      depth += netDelta
    }
    if (minDepth < 0) {
      let needed = -minDepth
      const upperBound = Math.max(1, first - MAX_CALL_EXPANSION_LINES)
      for (let ln = first - 1; ln >= upperBound; ln--) {
        const { netDelta } = scanLineParens(lines[ln - 1] ?? '')
        needed -= netDelta
        if (needed <= 0) {
          first = ln
          depth += -minDepth - needed
          break
        }
      }
    }
    if (depth > 0) {
      let remaining = depth
      const lowerBound = Math.min(lines.length, last + MAX_CALL_EXPANSION_LINES)
      for (let ln = last + 1; ln <= lowerBound; ln++) {
        const { netDelta } = scanLineParens(lines[ln - 1] ?? '')
        remaining += netDelta
        if (remaining <= 0) {
          last = ln
          break
        }
      }
    }

    const start = Math.min(span.start, lineStarts[first - 1] ?? span.start)
    const end = Math.max(span.end, lineEndOffset(lineStarts, content.length, last - 1))
    expanded.push({ start, end })
  }

  expanded.sort((a, b) => a.start - b.start)
  const merged: CharSpan[] = []
  for (const span of expanded) {
    const prev = merged[merged.length - 1]
    if (prev && span.start <= prev.end) {
      prev.end = Math.max(prev.end, span.end)
    } else {
      merged.push({ ...span })
    }
  }
  return merged
}

/**
 * Render a 1-based inclusive line window from a pre-split line array.
 *
 * @param lines - File lines.
 * @param from - First 1-based line (clamped to >= 1).
 * @param to - Last 1-based line (clamped to `lines.length`).
 * @returns Numbered snippet text and actual clamped 1-based range.
 */
export function renderLineWindow(
  lines: string[],
  from: number,
  to: number,
): { snippet: string; lineRange: LineRange } {
  if (lines.length === 0) return { snippet: '', lineRange: { start: 1, end: 1 } }
  const start = Math.max(1, Math.min(from, lines.length))
  const end = Math.max(start, Math.min(to, lines.length))
  return {
    snippet: numbered(lines, start, end).join('\n'),
    lineRange: { start, end },
  }
}

/**
 * Render up to 3 compact numbered neighborhoods for ambiguous match locations on disk.
 *
 * @param content - File text on disk.
 * @param lineNumbers - 1-based match start line numbers.
 * @param contextLines - Lines of context above and below each match.
 * @returns Numbered snippet and the line range of the first neighborhood, or null if empty.
 */
export function renderOccurrenceSnippets(
  content: string,
  lineNumbers: readonly number[],
  contextLines = 1,
): { snippet: string; lineRange: LineRange } | null {
  if (content === '' || lineNumbers.length === 0) return null
  const lines = content.split('\n')
  const ranges: LineRange[] = []
  for (const line of lineNumbers.slice(0, 3)) {
    const start = Math.max(1, line - contextLines)
    const end = Math.min(lines.length, line + contextLines)
    const prev = ranges[ranges.length - 1]
    if (prev && start <= prev.end + 1) {
      prev.end = Math.max(prev.end, end)
    } else {
      ranges.push({ start, end })
    }
  }
  const rows: string[] = []
  let budget = MAX_NEIGHBORHOOD_LINES
  for (const range of ranges) {
    if (budget <= 0) break
    if (rows.length > 0) rows.push('…')
    const clampedEnd = Math.min(range.end, range.start + budget - 1)
    rows.push(...numbered(lines, range.start, clampedEnd))
    budget -= clampedEnd - range.start + 1
  }
  if (rows.length === 0) return null
  return { snippet: rows.join('\n'), lineRange: ranges[0]! }
}

/** Matches a single side-effect import (`import './x.js'`). */
const SIDE_EFFECT_IMPORT_RE = /^\s*import\s+(['"])([^'"]+)\1\s*;?\s*$/

/** Matches a `from '...'` clause ending an import statement. */
const IMPORT_FROM_RE = /\bfrom\s+(['"])([^'"]+)\1\s*;?\s*$/

/**
 * Locate the actual import block on disk when `oldString` consists solely of
 * import statements whose order or specifier sorting was changed by a formatter.
 *
 * @param diskContent - Exact file text on disk.
 * @param oldString - Failed search text from the caller.
 * @returns Matching import block snippet and 1-based line range, or null.
 */
export function findImportBlockNeighborhood(
  diskContent: string,
  oldString: string,
): ImportBlockNeighborhood | null {
  const oldLines = oldString.split('\n')
  const specifiers: string[] = []
  let inStatement = false

  for (const rawLine of oldLines) {
    const trimmed = rawLine.trim()
    if (!trimmed || trimmed.startsWith('//')) continue
    if (!inStatement) {
      if (!/^import\b/.test(trimmed)) return null
      const sideEffect = SIDE_EFFECT_IMPORT_RE.exec(trimmed)
      if (sideEffect) {
        specifiers.push(sideEffect[2]!)
        continue
      }
      const fromMatch = IMPORT_FROM_RE.exec(trimmed)
      if (fromMatch) {
        specifiers.push(fromMatch[2]!)
        continue
      }
      inStatement = true
    } else {
      const fromMatch = IMPORT_FROM_RE.exec(trimmed)
      if (fromMatch) {
        specifiers.push(fromMatch[2]!)
        inStatement = false
      }
    }
  }
  if (inStatement || specifiers.length === 0) return null

  const wanted = new Set(specifiers)
  const fileLines = diskContent.split('\n')
  const diskImports: Array<{ start: number; end: number; specifier: string }> = []
  let stmtStart = -1

  for (let i = 0; i < fileLines.length; i++) {
    const trimmed = fileLines[i]!.trim()
    if (stmtStart < 0) {
      if (!/^import\b/.test(trimmed)) continue
      const sideEffect = SIDE_EFFECT_IMPORT_RE.exec(trimmed)
      if (sideEffect) {
        diskImports.push({ start: i + 1, end: i + 1, specifier: sideEffect[2]! })
        continue
      }
      const fromMatch = IMPORT_FROM_RE.exec(trimmed)
      if (fromMatch) {
        diskImports.push({ start: i + 1, end: i + 1, specifier: fromMatch[2]! })
        continue
      }
      stmtStart = i + 1
    } else {
      const fromMatch = IMPORT_FROM_RE.exec(trimmed)
      if (fromMatch) {
        diskImports.push({ start: stmtStart, end: i + 1, specifier: fromMatch[2]! })
        stmtStart = -1
      } else if (/^(?:export|function|const|let|var|class)\b/.test(trimmed)) {
        stmtStart = -1
      }
    }
  }

  const matched = diskImports.filter((imp) => wanted.has(imp.specifier))
  if (matched.length === 0) return null

  const minStart = matched[0]!.start
  const maxEnd = matched[matched.length - 1]!.end
  const matchedSpecifiers = [...new Set(matched.map((m) => m.specifier))]

  if (maxEnd - minStart + 1 <= MAX_NEIGHBORHOOD_LINES) {
    const rendered = renderLineWindow(fileLines, minStart, maxEnd)
    return {
      specifiers: matchedSpecifiers,
      lineRange: rendered.lineRange,
      snippet: rendered.snippet,
    }
  }

  const rows: string[] = []
  let budget = MAX_NEIGHBORHOOD_LINES
  for (const imp of matched) {
    if (budget <= 0) break
    if (rows.length > 0) rows.push('…')
    const clampedEnd = Math.min(imp.end, imp.start + budget - 1)
    rows.push(...numbered(fileLines, imp.start, clampedEnd))
    budget -= clampedEnd - imp.start + 1
  }
  return {
    specifiers: matchedSpecifiers,
    lineRange: { start: matched[0]!.start, end: matched[0]!.end },
    snippet: rows.join('\n'),
  }
}

interface CanonicalSource {
  text: string
  map: number[]
}

/**
 * Canonicalize source text while preserving word boundaries and exact character offsets
 * back into the original string. Collapses whitespace runs, drops whitespace adjacent to
 * structural punctuation, drops trailing commas before `)` / `]` / `}`, and optionally
 * normalizes line-ending semicolons and quote style.
 *
 * @param source - Original source text.
 * @param options - Optional semicolon and quote normalization flags.
 * @returns Canonicalized string and parallel source offset map.
 */
function canonicalizeSource(
  source: string,
  options: { stripSemicolons?: boolean; normalizeQuotes?: boolean } = {},
): CanonicalSource {
  const chars: string[] = []
  const map: number[] = []
  let pendingSpaceAt = -1

  for (let i = 0; i < source.length; i++) {
    const ch = source[i]!
    if (/\s/.test(ch)) {
      if (chars.length > 0 && pendingSpaceAt < 0) pendingSpaceAt = i
      continue
    }
    if (ch === ',') {
      let j = i + 1
      while (j < source.length && /\s/.test(source[j]!)) j++
      const next = source[j]
      if (next === ')' || next === ']' || next === '}') continue
    }
    if (options.stripSemicolons && ch === ';') {
      let j = i + 1
      while (j < source.length && (source[j] === ' ' || source[j] === '\t')) j++
      if (j === source.length || source[j] === '\n' || source[j] === '\r') continue
    }
    const emitted = options.normalizeQuotes && ch === '"' ? "'" : ch
    if (pendingSpaceAt >= 0) {
      const prev = chars[chars.length - 1]!
      if (!FORMAT_PUNCT_GLUE.has(prev) && !FORMAT_PUNCT_GLUE.has(emitted)) {
        chars.push(' ')
        map.push(pendingSpaceAt)
      }
      pendingSpaceAt = -1
    }
    chars.push(emitted)
    map.push(i)
  }

  return { text: chars.join(''), map }
}

/**
 * Find non-overlapping word-boundary-safe matches of canonicalized `oldString` in `diskContent`.
 *
 * @param diskContent - Exact file text on disk.
 * @param oldString - Search text.
 * @param lineStarts - Precomputed line-start offsets for `diskContent`.
 * @param options - Canonicalization options.
 * @returns Deduplicated 1-based line ranges on disk.
 */
function findCanonicalLineRanges(
  diskContent: string,
  oldString: string,
  lineStarts: number[],
  options: { stripSemicolons?: boolean; normalizeQuotes?: boolean },
): LineRange[] {
  const needle = canonicalizeSource(oldString, options).text
  if (needle.length < 4) return []
  const hay = canonicalizeSource(diskContent, options)
  if (hay.text.length < needle.length) return []

  const startsWithWord = /\w/.test(needle[0]!)
  const endsWithWord = /\w/.test(needle[needle.length - 1]!)
  const ranges: LineRange[] = []
  let pos = 0

  while (pos <= hay.text.length - needle.length && ranges.length < 20) {
    const at = hay.text.indexOf(needle, pos)
    if (at < 0) break
    const endIdx = at + needle.length
    const leftOk = !startsWithWord || at === 0 || !/\w/.test(hay.text[at - 1]!)
    const rightOk = !endsWithWord || endIdx >= hay.text.length || !/\w/.test(hay.text[endIdx]!)
    if (leftOk && rightOk) {
      const origStart = hay.map[at]!
      const origEnd = hay.map[endIdx - 1]!
      const startLine = lineAt(lineStarts, origStart)
      const endLine = lineAt(lineStarts, origEnd)
      const prev = ranges[ranges.length - 1]
      if (!prev || prev.start !== startLine || prev.end !== endLine) {
        ranges.push({ start: startLine, end: endLine })
      }
      pos = endIdx
    } else {
      pos = at + 1
    }
  }

  return ranges
}

/**
 * Locate the exact matching source neighborhood on disk when a formatter wrapped
 * a multiline call, inserted trailing commas, or adjusted indentation/quotes/semicolons.
 * Strictly read-only diagnostic helper: never mutates file contents.
 *
 * @param diskContent - Exact file text on disk.
 * @param oldString - Failed search text.
 * @returns Unique or ambiguous match ranges plus numbered disk snippet, or null.
 */
export function findFormattedMatchNeighborhood(
  diskContent: string,
  oldString: string,
): FormattedMatchNeighborhood | null {
  if (!diskContent || !oldString.trim()) return null
  const lineStarts = lineStartsOf(diskContent)
  let matches = findCanonicalLineRanges(diskContent, oldString, lineStarts, {})
  if (matches.length === 0) {
    matches = findCanonicalLineRanges(diskContent, oldString, lineStarts, {
      stripSemicolons: true,
      normalizeQuotes: true,
    })
  }
  if (matches.length === 0) return null

  const fileLines = diskContent.split('\n')
  if (matches.length === 1) {
    const only = matches[0]!
    const targetSize = only.end - only.start + 1
    const context = targetSize + 4 <= MAX_NEIGHBORHOOD_LINES ? 2 : 0
    const from = Math.max(1, only.start - context)
    const to = Math.min(
      fileLines.length,
      Math.min(only.end + context, from + MAX_NEIGHBORHOOD_LINES - 1),
    )
    const rendered = renderLineWindow(fileLines, from, to)
    return {
      kind: 'unique',
      matches,
      lineRange: rendered.lineRange,
      snippet: rendered.snippet,
    }
  }

  const rendered = renderOccurrenceSnippets(
    diskContent,
    matches.map((m) => m.start),
    1,
  )
  return {
    kind: 'ambiguous',
    matches,
    lineRange: rendered?.lineRange ?? matches[0]!,
    snippet: rendered?.snippet ?? '',
  }
}
