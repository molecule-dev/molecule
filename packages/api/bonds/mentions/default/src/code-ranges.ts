/**
 * Finds the Markdown code in a text — fenced blocks and inline code spans —
 * so mentions inside it can be skipped.
 *
 * Every pass is a single left-to-right scan with no regular expressions, so
 * the cost grows linearly with the text whatever it contains.
 *
 * @module
 */

/** A half-open `[start, end)` range of indices into the input. */
export interface TextRange {
  /** First index inside the range. */
  start: number
  /** Index just past the range. */
  end: number
}

/** The fence characters: ```` ``` ```` and `~~~`. */
const BACKTICK = '`'
const TILDE = '~'

/** The fewest fence characters that open or close a fenced block. */
const MIN_FENCE_LENGTH = 3

/** A fence line's marker: which character, how many, and what it can do. */
interface FenceMarker {
  char: string
  length: number
  /** The line can open a block (a backtick fence's info string has no backtick). */
  canOpen: boolean
  /** The line can close a block (nothing but whitespace after the marker). */
  canClose: boolean
}

const isLineSpace = (char: string | undefined): boolean =>
  char === ' ' || char === '\t' || char === '\r'

/**
 * Reads the fence marker at the start of a line, if any.
 *
 * @param text - The whole text.
 * @param lineStart - Index of the line's first character.
 * @param lineEnd - Index of the line's `\n` (or the text's end).
 * @returns The marker, or `undefined` when the line is not a fence line.
 */
const readFence = (text: string, lineStart: number, lineEnd: number): FenceMarker | undefined => {
  let i = lineStart
  while (i < lineEnd && isLineSpace(text[i])) i++
  const char = text[i]
  if (char !== BACKTICK && char !== TILDE) return undefined
  const markerStart = i
  while (i < lineEnd && text[i] === char) i++
  const length = i - markerStart
  if (length < MIN_FENCE_LENGTH) return undefined
  let canOpen = true
  let canClose = true
  for (let j = i; j < lineEnd; j++) {
    const rest = text[j]
    if (!isLineSpace(rest)) canClose = false
    if (rest === BACKTICK && char === BACKTICK) canOpen = false
  }
  return { char, length, canOpen, canClose }
}

const isBlankLine = (text: string, lineStart: number, lineEnd: number): boolean => {
  for (let i = lineStart; i < lineEnd; i++) {
    if (!isLineSpace(text[i])) return false
  }
  return true
}

/** One run of consecutive backticks. */
interface BacktickRun {
  start: number
  length: number
}

/**
 * Whether the character at `index` is escaped by an odd number of backslashes.
 *
 * @param text - The whole text.
 * @param index - The character to check.
 * @param floor - Never look before this index.
 * @returns `true` when the character is backslash-escaped.
 */
const isEscaped = (text: string, index: number, floor: number): boolean => {
  let slashes = 0
  for (let i = index - 1; i >= floor && text[i] === '\\'; i--) slashes++
  return slashes % 2 === 1
}

/**
 * Appends the inline code spans of one paragraph, following CommonMark: a span
 * opens at a run of N backticks (not backslash-escaped) and closes at the next
 * run of exactly N; an opener with no closer is literal text.
 *
 * @param text - The whole text.
 * @param start - The paragraph's first index.
 * @param end - Index just past the paragraph.
 * @param ranges - Receives the spans, in order.
 */
const addInlineCodeSpans = (
  text: string,
  start: number,
  end: number,
  ranges: TextRange[],
): void => {
  // A bounded loop, not `indexOf`: `indexOf` would search past `end` to the
  // end of the text for every paragraph — quadratic over many paragraphs.
  const runs: BacktickRun[] = []
  for (let i = start; i < end;) {
    if (text[i] !== BACKTICK) {
      i++
      continue
    }
    let j = i
    while (j < end && text[j] === BACKTICK) j++
    runs.push({ start: i, length: j - i })
    i = j
  }
  if (runs.length < 2) return

  // Run indices by run length, consumed front to back: each closer lookup only
  // moves forward, so matching all runs is linear in their number.
  const byLength = new Map<number, { indices: number[]; head: number }>()
  runs.forEach((run, index) => {
    const queue = byLength.get(run.length)
    if (queue) queue.indices.push(index)
    else byLength.set(run.length, { indices: [index], head: 0 })
  })
  const nextRunOfLength = (length: number, after: number): number => {
    const queue = byLength.get(length)
    if (!queue) return -1
    while (queue.head < queue.indices.length && queue.indices[queue.head] <= after) {
      queue.head++
    }
    return queue.head < queue.indices.length ? queue.indices[queue.head] : -1
  }

  let floor = start
  for (let i = 0; i < runs.length;) {
    const run = runs[i]
    let openStart = run.start
    let openLength = run.length
    if (isEscaped(text, run.start, floor)) {
      openStart++
      openLength--
    }
    const closer = openLength > 0 ? nextRunOfLength(openLength, i) : -1
    if (closer === -1) {
      floor = run.start + run.length
      i++
      continue
    }
    const close = runs[closer]
    ranges.push({ start: openStart, end: close.start + close.length })
    floor = close.start + close.length
    i = closer + 1
  }
}

/**
 * Finds the Markdown code in a text.
 *
 * - A fenced block opens at a line whose first non-blank characters are three
 *   or more backticks or tildes (a backtick fence's info string may not
 *   contain a backtick), and closes at a line holding only a run of the same
 *   character at least as long — or at the end of the text.
 * - Inline code spans follow CommonMark and never cross a blank line or a
 *   fenced block.
 *
 * @param text - The text to scan.
 * @returns Non-overlapping ranges sorted by `start`.
 */
export const findCodeRanges = (text: string): TextRange[] => {
  const ranges: TextRange[] = []
  let fence: { char: string; length: number; start: number } | undefined
  let paragraphStart = -1

  const flushParagraph = (end: number): void => {
    if (paragraphStart !== -1) addInlineCodeSpans(text, paragraphStart, end, ranges)
    paragraphStart = -1
  }

  let lineStart = 0
  for (;;) {
    const newline = text.indexOf('\n', lineStart)
    const lineEnd = newline === -1 ? text.length : newline
    const marker = readFence(text, lineStart, lineEnd)
    if (fence) {
      if (
        marker &&
        marker.canClose &&
        marker.char === fence.char &&
        marker.length >= fence.length
      ) {
        ranges.push({ start: fence.start, end: lineEnd })
        fence = undefined
      }
    } else if (marker?.canOpen) {
      flushParagraph(lineStart)
      fence = { char: marker.char, length: marker.length, start: lineStart }
    } else if (isBlankLine(text, lineStart, lineEnd)) {
      flushParagraph(lineStart)
    } else if (paragraphStart === -1) {
      paragraphStart = lineStart
    }
    if (newline === -1) break
    lineStart = newline + 1
  }

  if (fence) ranges.push({ start: fence.start, end: text.length })
  else flushParagraph(text.length)
  return ranges
}
