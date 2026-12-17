/**
 * The mention scanner behind `parse()` and `extractHandles()`.
 *
 * It visits each `@` once and tries two sticky regular expressions there,
 * both with strictly bounded quantifiers over disjoint character classes, so
 * the work per `@` is capped and the scan is linear in the text length —
 * hostile input cannot trigger catastrophic backtracking.
 *
 * @module
 */

import type { MentionMatch, MentionParseOptions } from '@molecule/api-mentions'

import { findCodeRanges, type TextRange } from './code-ranges.js'
import { assertText, resolveParseOptions } from './options.js'

/** The longest plain handle, in code points (separators included). */
export const MAX_HANDLE_LENGTH = 64

/** The longest structured-mention display name, in code points. */
export const MAX_DISPLAY_NAME_LENGTH = 100

/** The longest structured-mention id, in characters. */
export const MAX_ID_LENGTH = 128

/**
 * A plain handle after its `@`: a letter, digit or underscore, then letters,
 * digits, marks or underscores, optionally joined by single `.` or `-`
 * separators — so it never ends in a separator (`@alice.` is `alice`). The
 * repetition bound exceeds {@link MAX_HANDLE_LENGTH} so a longer handle is
 * seen whole and rejected, never cut short.
 */
const PLAIN_HANDLE = new RegExp(
  `[\\p{L}\\p{N}_](?:[.-]?[\\p{L}\\p{M}\\p{N}_]){0,${MAX_HANDLE_LENGTH}}`,
  'uy',
)

/** A structured mention: `@[Display Name](id)`. */
const STRUCTURED_MENTION = new RegExp(
  `@\\[([^\\[\\]\\r\\n]{1,${MAX_DISPLAY_NAME_LENGTH}})\\]\\(([A-Za-z0-9_.:-]{1,${MAX_ID_LENGTH}})\\)`,
  'uy',
)

/** A letter, combining mark, digit or underscore. */
const WORD_CHAR = /^[\p{L}\p{M}\p{N}_]$/u

/**
 * Characters that stop an `@` right after them from starting a plain mention:
 * email local parts (`jane.doe@`, `x+tag@`), URL paths (`site.com/@jane`),
 * escapes (`\@jane`), query strings and repeated `@`. Markdown emphasis
 * markers `*` and `~` are not here, so `*@jane*` and `~~@jane~~` mention jane.
 */
const BLOCKED_BEFORE = new Set(['@', '.', '/', '\\', '+', '-', '=', '%', '&'])

/**
 * Characters that stop a handle right before them from being a mention:
 * `@jane@example.social` (a remote address) and `@scope/package` (a path).
 */
const BLOCKED_AFTER = new Set(['@', '/'])

/**
 * The code point that ends just before `index` (surrogate pairs joined).
 *
 * @param text - The text.
 * @param index - The index after the code point.
 * @returns The code point as a string, or `undefined` at the start of the text.
 */
const codePointBefore = (text: string, index: number): string | undefined => {
  if (index <= 0) return undefined
  const low = text.charCodeAt(index - 1)
  if (low >= 0xdc00 && low <= 0xdfff && index >= 2) {
    const high = text.charCodeAt(index - 2)
    if (high >= 0xd800 && high <= 0xdbff) return text.slice(index - 2, index)
  }
  return text[index - 1]
}

const codePointLength = (value: string): number => {
  let length = 0
  for (const _codePoint of value) length++
  return length
}

/**
 * Whether a code range that starts before `end` runs past it — a code span
 * that swallows a structured mention's closing `](id)`. A span wholly inside
 * the display name does not count.
 *
 * @param code - Code ranges, sorted and non-overlapping.
 * @param from - The first range that ends after the mention's `@`.
 * @param end - Index just past the mention.
 * @returns `true` when code crosses the mention's end.
 */
const crossesCode = (code: TextRange[], from: number, end: number): boolean => {
  for (let i = from; i < code.length && code[i].start < end; i++) {
    if (code[i].end > end) return true
  }
  return false
}

/**
 * Matches a structured mention at `at`.
 *
 * @param text - The text.
 * @param at - Index of an `@` outside code.
 * @param code - Code ranges, sorted and non-overlapping.
 * @param nextCode - The first range in `code` that ends after `at`.
 * @returns The match, or `undefined`.
 */
const matchStructured = (
  text: string,
  at: number,
  code: TextRange[],
  nextCode: number,
): MentionMatch | undefined => {
  if (text[at + 1] !== '[' || codePointBefore(text, at) === '\\') return undefined
  STRUCTURED_MENTION.lastIndex = at
  const found = STRUCTURED_MENTION.exec(text)
  if (!found) return undefined
  const [raw, name, id] = found
  const end = at + raw.length
  const displayName = name.trim()
  if (displayName === '' || crossesCode(code, nextCode, end)) return undefined
  return { raw, handle: id, id, displayName, start: at, end }
}

/**
 * Matches a plain `@handle` at `at`.
 *
 * @param text - The text.
 * @param at - Index of an `@`.
 * @returns The match, or `undefined`.
 */
const matchPlain = (text: string, at: number): MentionMatch | undefined => {
  const before = codePointBefore(text, at)
  if (before !== undefined && (BLOCKED_BEFORE.has(before) || WORD_CHAR.test(before))) {
    return undefined
  }
  PLAIN_HANDLE.lastIndex = at + 1
  const found = PLAIN_HANDLE.exec(text)
  if (!found) return undefined
  const handle = found[0]
  const end = at + 1 + handle.length
  const after = text[end]
  if (
    codePointLength(handle) > MAX_HANDLE_LENGTH ||
    (after !== undefined && BLOCKED_AFTER.has(after))
  ) {
    return undefined
  }
  return { raw: `@${handle}`, handle, start: at, end }
}

/**
 * Yields the mentions of a text in order, skipping Markdown code when asked.
 *
 * @param text - The text to scan.
 * @param ignoreCodeBlocks - Skip fenced blocks and inline code spans.
 * @yields {MentionMatch} Each mention, in text order, never overlapping.
 */
export function* scanMentions(text: string, ignoreCodeBlocks: boolean): Generator<MentionMatch> {
  const code: TextRange[] = ignoreCodeBlocks ? findCodeRanges(text) : []
  let next = 0
  let at = text.indexOf('@')
  while (at !== -1) {
    while (next < code.length && code[next].end <= at) next++
    const range: TextRange | undefined = code[next]
    if (range !== undefined && range.start <= at) {
      at = text.indexOf('@', range.end)
      continue
    }
    const match = matchStructured(text, at, code, next) ?? matchPlain(text, at)
    if (match) {
      yield match
      at = text.indexOf('@', match.end)
    } else {
      at = text.indexOf('@', at + 1)
    }
  }
}

/**
 * The form `extractHandles()` returns a handle in: Unicode NFC, lowercased.
 * Store or look up usernames in the same form so `@José` and `@JOSÉ` resolve
 * to one user.
 *
 * @param handle - A handle, without the `@`.
 * @returns The normalized handle.
 */
export const normalizeHandle = (handle: string): string => handle.normalize('NFC').toLowerCase()

/**
 * Finds the mentions in a text.
 *
 * @param text - The text to scan.
 * @param options - `maxMentions` (first N matches) and `ignoreCodeBlocks` (default `true`).
 * @returns The mentions in text order, never overlapping.
 * @throws {TypeError} If `text` is not a string or an option has the wrong type.
 * @throws {RangeError} If `maxMentions` is not a whole number ≥ 0.
 */
export const parse = (text: string, options?: MentionParseOptions): MentionMatch[] => {
  assertText(text, 'parse')
  const { maxMentions, ignoreCodeBlocks } = resolveParseOptions(options, 'parse')
  const matches: MentionMatch[] = []
  if (maxMentions === 0) return matches
  for (const match of scanMentions(text, ignoreCodeBlocks)) {
    matches.push(match)
    if (matches.length >= maxMentions) break
  }
  return matches
}

/**
 * Lists the distinct handles mentioned in a text, normalized with
 * {@link normalizeHandle}, in order of first appearance. A structured mention
 * contributes its id.
 *
 * @param text - The text to scan.
 * @param options - `maxMentions` (first N distinct handles) and `ignoreCodeBlocks` (default `true`).
 * @returns The distinct normalized handles.
 * @throws {TypeError} If `text` is not a string or an option has the wrong type.
 * @throws {RangeError} If `maxMentions` is not a whole number ≥ 0.
 */
export const extractHandles = (text: string, options?: MentionParseOptions): string[] => {
  assertText(text, 'extractHandles')
  const { maxMentions, ignoreCodeBlocks } = resolveParseOptions(options, 'extractHandles')
  const handles = new Set<string>()
  if (maxMentions === 0) return []
  for (const match of scanMentions(text, ignoreCodeBlocks)) {
    handles.add(normalizeHandle(match.handle))
    if (handles.size >= maxMentions) break
  }
  return [...handles]
}
