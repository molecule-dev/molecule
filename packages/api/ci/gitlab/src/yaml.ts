/**
 * Deterministic, dependency-free YAML emitter for CI configuration.
 *
 * Every string is written so that BOTH a YAML 1.2 parser and a YAML 1.1
 * parser (GitLab reads `.gitlab-ci.yml` with Ruby's Psych, a 1.1 parser) read
 * back the exact same string: plain when unambiguous, single-quoted when a
 * plain scalar would change type or meaning, a literal block (`|` / `|-`) for
 * multi-line text, and double-quoted with escapes when nothing else can
 * represent the characters faithfully.
 *
 * @module
 */

/** A value the emitter can write: JSON-like data (plain objects, arrays, scalars). */
export type YamlValue = unknown

/**
 * Builds a regex character-class range from code points (kept out of the
 * source text so no control or line-break character is ever written raw).
 *
 * @param from - First code point.
 * @param to - Last code point.
 * @returns The `a-b` range fragment.
 */
const codeRange = (from: number, to: number): string =>
  `${String.fromCodePoint(from)}-${String.fromCodePoint(to)}`

/**
 * Characters a single-quoted or plain scalar cannot carry faithfully: C0/C1
 * controls (except tab U+0009 and line feed U+000A), and the code points
 * YAML 1.1 treats as line breaks (NEL U+0085, LS U+2028, PS U+2029) or that
 * parsers strip (BOM U+FEFF).
 */
const NEEDS_ESCAPES = new RegExp(
  `[${codeRange(0x00, 0x08)}${codeRange(0x0b, 0x1f)}${codeRange(0x7f, 0x9f)}` +
    `${String.fromCodePoint(0x2028, 0x2029, 0xfeff)}]`,
)

/** A UTF-16 surrogate without its pair (not representable in a quoted-less scalar). */
const LONE_SURROGATE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/

/**
 * Anything starting like a number (`20`, `20.10`, `-1`, `.5`, `0x1A`, `0o17`,
 * `1_000`, `1,000` — Psych reads commas as digit separators — `12:30`
 * sexagesimal, `2026-12-17` and `2001-12-14 21:59:43.10 -5` timestamps) made
 * only of number-ish characters and spaces. Over-matching only adds harmless
 * quotes (`'1 week'`); under-matching flips a type.
 */
const LOOKS_NUMERIC = /^[-+]?\.?[0-9][0-9A-Za-z_,.:+ -]*$/

/** Boolean and null words of YAML 1.1 and 1.2, in any casing. */
const BOOL_OR_NULL = /^(y|n|yes|no|true|false|on|off|null)$/i

/**
 * Reports whether a single-line string must be quoted to round-trip as the
 * same string in YAML 1.1 and 1.2.
 *
 * @param value - Single-line string without escape-only characters.
 * @returns `true` when the plain form would be invalid or read differently.
 */
export const needsQuotes = (value: string): boolean => {
  if (value === '') return true
  // Leading/trailing whitespace is trimmed from plain scalars.
  if (value !== value.trim()) return true
  // `: ` starts a mapping value and ` #` a comment; quoting every `:`/`#`
  // (and any quote character or tab) is the conservative, always-correct rule.
  if (/[:#'"\t]/.test(value)) return true
  // Indicator characters that cannot start a plain scalar, plus `$`
  // (expression-looking values stay visibly literal), `<` (`<<` merge key),
  // `=` (YAML 1.1 value key) and `~` (null).
  if (/^[[\]{},&*!|>%@`$<=~]/.test(value)) return true
  // `- ` / `? ` (or a lone `-` / `?`) read as block indicators.
  if (/^[-?](\s|$)/.test(value)) return true
  // Document markers.
  if (/^(---|\.\.\.)/.test(value)) return true
  if (BOOL_OR_NULL.test(value)) return true
  if (LOOKS_NUMERIC.test(value)) return true
  if (/^[-+]?\.(inf|nan)$/i.test(value)) return true
  return false
}

/**
 * Writes a double-quoted scalar, escaping every character YAML requires or
 * that a 1.1 parser would treat as a line break.
 *
 * @param value - Any string.
 * @returns The double-quoted YAML scalar.
 */
const doubleQuote = (value: string): string => {
  let out = '"'
  for (const char of value) {
    const code = char.codePointAt(0) ?? 0
    if (char === '\\') out += '\\\\'
    else if (char === '"') out += '\\"'
    else if (char === '\n') out += '\\n'
    else if (char === '\t') out += '\\t'
    else if (char === '\r') out += '\\r'
    else if (
      code < 0x20 ||
      (code >= 0x7f && code <= 0x9f) ||
      code === 0x2028 ||
      code === 0x2029 ||
      code === 0xfeff ||
      (code >= 0xd800 && code <= 0xdfff)
    ) {
      out += `\\u${code.toString(16).toUpperCase().padStart(4, '0')}`
    } else out += char
  }
  return `${out}"`
}

/**
 * Writes a single-quoted scalar (the only escape is `''` for `'`).
 *
 * @param value - Single-line string without escape-only characters.
 * @returns The single-quoted YAML scalar.
 */
const singleQuote = (value: string): string => `'${value.replace(/'/g, "''")}'`

/**
 * Reports whether a multi-line string survives a literal block scalar exactly:
 * no leading-indented first content line (it would break indentation
 * detection), no trailing whitespace on any line, at most one trailing newline
 * (clip/strip chomping), and at least one non-blank line.
 *
 * @param value - A string containing `\n`.
 * @returns `true` when `|` / `|-` represents it faithfully.
 */
const isBlockSafe = (value: string): boolean =>
  value.trim() !== '' && !/^\n*[ \t]/.test(value) && !/[ \t]$/m.test(value) && !/\n\n$/.test(value)

/**
 * Serializes a string scalar.
 *
 * @param value - The string.
 * @param depth - Indentation depth (2-space levels) for block scalar content.
 * @param allowBlock - Whether a literal block scalar may be used (not for keys).
 * @returns The YAML scalar text (may span lines for block scalars).
 */
const renderString = (value: string, depth: number, allowBlock: boolean): string => {
  if (NEEDS_ESCAPES.test(value) || LONE_SURROGATE.test(value)) return doubleQuote(value)
  if (value.includes('\n')) {
    if (!allowBlock || !isBlockSafe(value)) return doubleQuote(value)
    const pad = '  '.repeat(depth)
    const keepFinalNewline = value.endsWith('\n')
    const body = (keepFinalNewline ? value.slice(0, -1) : value)
      .split('\n')
      .map((line) => (line === '' ? '' : pad + line))
      .join('\n')
    return `${keepFinalNewline ? '|' : '|-'}\n${body}`
  }
  return needsQuotes(value) ? singleQuote(value) : value
}

/**
 * Serializes a number (non-finite values use YAML's `.inf` / `.nan` forms).
 *
 * @param value - The number.
 * @returns The YAML scalar text.
 */
const renderNumber = (value: number): string => {
  if (Number.isNaN(value)) return '.nan'
  if (value === Infinity) return '.inf'
  if (value === -Infinity) return '-.inf'
  return String(value)
}

/**
 * Narrows to a plain data object (`{}` literal or `Object.create(null)`).
 *
 * @param value - Any value.
 * @returns `true` for plain objects; class instances (Date, Map…) are excluded.
 */
const isPlainObject = (value: unknown): value is Record<string, unknown> => {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value) as unknown
  return proto === Object.prototype || proto === null
}

/**
 * Lists an object's entries, dropping `undefined` values (JSON semantics:
 * an absent optional field must not become `null`).
 *
 * @param value - A plain object.
 * @returns Its defined entries in insertion order.
 */
const definedEntries = (value: Record<string, unknown>): Array<[string, unknown]> =>
  Object.entries(value).filter(([, entry]) => entry !== undefined)

/**
 * Reports whether a value renders as an indented block (non-empty mapping or sequence).
 *
 * @param value - Any value.
 * @returns `true` for non-empty arrays and objects with defined entries.
 */
const isBlockCollection = (value: unknown): boolean =>
  (Array.isArray(value) && value.length > 0) ||
  (isPlainObject(value) && definedEntries(value).length > 0)

/**
 * Serializes a mapping key (always single-line; YAML caps implicit keys at 1024 chars).
 *
 * @param key - The key.
 * @returns The YAML key text.
 * @throws {RangeError} When the key is longer than 1024 characters.
 */
const renderKey = (key: string): string => {
  if (key.length > 1024) {
    throw new RangeError(`YAML mapping keys are limited to 1024 characters (got ${key.length})`)
  }
  // YAML 1.1 parsers (Psych) treat `<<` as a merge key even when quoted
  // unless it is explicitly tagged as a string.
  if (key === '<<') return "!!str '<<'"
  return renderString(key, 0, false)
}

/**
 * Serializes a scalar or an empty collection on the current line.
 *
 * @param value - The value.
 * @param depth - Indentation depth for block scalar content.
 * @returns The inline YAML text.
 * @throws {TypeError} For values JSON-like YAML cannot represent (functions, symbols, bigint, class instances).
 */
const renderInline = (value: unknown, depth: number): string => {
  if (value === null || value === undefined) return 'null'
  if (typeof value === 'boolean') return String(value)
  if (typeof value === 'number') return renderNumber(value)
  if (typeof value === 'string') return renderString(value, depth, true)
  if (Array.isArray(value)) return '[]'
  if (isPlainObject(value)) return '{}'
  const kind = typeof value === 'object' ? (value.constructor?.name ?? 'object') : typeof value
  throw new TypeError(`Cannot serialize a ${kind} value to YAML`)
}

/**
 * Serializes a non-empty mapping or sequence as indented block lines.
 *
 * @param value - A non-empty plain object or array.
 * @param depth - Indentation depth (2-space levels) of this collection.
 * @param ancestors - Collections currently being serialized (cycle detection).
 * @returns The lines (block scalars may embed newlines within one entry).
 * @throws {TypeError} On circular structures.
 */
const renderBlock = (value: unknown, depth: number, ancestors: Set<unknown>): string[] => {
  if (ancestors.has(value)) throw new TypeError('Cannot serialize a circular structure to YAML')
  ancestors.add(value)
  const pad = '  '.repeat(depth)
  const lines: string[] = []
  if (Array.isArray(value)) {
    for (const item of value) {
      if (isBlockCollection(item)) {
        // The item's first line moves onto the dash line; the rest keep their
        // depth, so nested mappings stay children of the item.
        const child = renderBlock(item, depth + 1, ancestors)
        lines.push(`${pad}- ${child[0].slice(pad.length + 2)}`, ...child.slice(1))
      } else {
        lines.push(`${pad}- ${renderInline(item, depth + 1)}`)
      }
    }
  } else if (isPlainObject(value)) {
    for (const [key, entry] of definedEntries(value)) {
      const renderedKey = renderKey(key)
      if (isBlockCollection(entry)) {
        lines.push(`${pad}${renderedKey}:`, ...renderBlock(entry, depth + 1, ancestors))
      } else {
        lines.push(`${pad}${renderedKey}: ${renderInline(entry, depth + 1)}`)
      }
    }
  }
  ancestors.delete(value)
  return lines
}

/**
 * Serializes top-level entries as a YAML document, in the given order,
 * skipping `undefined` values and separating entries with a blank line.
 *
 * @param entries - Top-level key/value pairs.
 * @returns The YAML document text, ending with a newline.
 * @throws {Error} When a key repeats (YAML forbids duplicate keys).
 */
export const stringifyYAML = (entries: Array<[string, YamlValue]>): string => {
  const seen = new Set<string>()
  const blocks: string[] = []
  for (const [key, value] of entries) {
    if (value === undefined) continue
    if (seen.has(key)) throw new Error(`Duplicate top-level YAML key "${key}"`)
    seen.add(key)
    blocks.push(renderBlock({ [key]: value }, 0, new Set()).join('\n'))
  }
  return blocks.length === 0 ? '{}\n' : `${blocks.join('\n\n')}\n`
}
