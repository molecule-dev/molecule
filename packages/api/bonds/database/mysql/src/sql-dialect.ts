/**
 * The slice of SQL masking this bond needs to see a real `CREATE UNIQUE INDEX`
 * statement rather than the same words inside a comment or a string literal.
 *
 * It lives in the bond because refusing (or translating) a construct IS the
 * bond's responsibility: this provider has no partial indexes, and rebuilding a
 * UNIQUE partial index from its column list would enforce uniqueness on every
 * row. The general question — which constructs a selection needs and whether the
 * selected provider supports them — is compilation work shared by every harness
 * (`mlcl/src/lib/sql-requirements.ts`), not this module's job.
 *
 * @module
 */

/** One UNIQUE index this provider cannot reproduce as written. */
export interface UniquePartialIndex {
  /** The exact predicate, e.g. `WHERE "isDefault" = true`. */
  detail: string
  /** The whole statement, trimmed, for diagnostics. */
  statement: string
}

/** `CREATE [UNIQUE] INDEX [IF NOT EXISTS] <name> ON <table> <rest>;`. */
const CREATE_INDEX =
  /CREATE\s+(UNIQUE\s+)?INDEX\s+(?:IF\s+NOT\s+EXISTS\s+)?"?([\w-]+)"?\s+ON\s+"?([\w-]+)"?\s*([^;]*);/gi

/** Server settings that affect the positions of executable parameter markers. */
export interface MysqlSyntax {
  backslashEscapes: boolean
  ansiQuotes: boolean
  version: number
  maria: boolean
}

/**
 * Transform SQL code and quoted/comment spans separately.
 */
export function mapSql(
  text: string,
  code: (span: string) => string,
  protectedSpan: (span: string) => string,
  syntax?: MysqlSyntax,
): string {
  let result = ''
  let last = 0
  let index = 0
  const tag = /\$(?:[\p{L}_][\p{L}\p{N}_]*)?\$/uy
  while (index < text.length) {
    const start = index
    const char = text[index++]
    if (char === '#' || (text.startsWith('--', start) && /\s/.test(text[start + 2] ?? ' '))) {
      while (index < text.length && !/[\r\n]/.test(text[index])) index++
    } else if (text.startsWith('/*', start)) {
      const close = text.indexOf('*/', index + 1)
      index = close < 0 ? text.length : close + 2
      if (syntax && close >= 0) {
        const header = /^\/\*(M?)!(\d{5,6})?/.exec(text.slice(start, start + 11))
        if (header) {
          const version = Number(header[2] ?? 0)
          const applies = header[1]
            ? syntax.maria
            : !(syntax.maria && version >= 50700 && version <= 99999)
          if (applies && syntax.version >= version) {
            // These comments contain SQL that the server executes. Only mask
            // the delimiters; quoted text inside follows the session's rules.
            result += code(text.slice(last, start)) + protectedSpan(header[0])
            result += mapSql(
              text.slice(start + header[0].length, close),
              code,
              protectedSpan,
              syntax,
            )
            result += protectedSpan('*/')
            last = index
            continue
          }
        }
      }
    } else if (char === "'" || char === '"' || char === '`') {
      while (index < text.length) {
        const next = text[index++]
        if (
          next === '\\' &&
          char !== '`' &&
          syntax?.backslashEscapes !== false &&
          !(syntax?.ansiQuotes && char === '"')
        )
          index = Math.min(index + 1, text.length)
        else if (next === char) {
          if (text[index] !== char) break
          index++
        }
      }
    } else if (char === '$' && !/[\p{L}\p{N}_$]/u.test(text[start - 1] ?? '')) {
      tag.lastIndex = start
      const delimiter = tag.exec(text)?.[0]
      if (!delimiter) continue
      const close = text.indexOf(delimiter, tag.lastIndex)
      index = close < 0 ? text.length : close + delimiter.length
    } else {
      continue
    }
    result += code(text.slice(last, start)) + protectedSpan(text.slice(start, index))
    last = index
  }
  return result + code(text.slice(last))
}

/** Mask protected spans while retaining the original offsets for keyword and parameter scanning. */
export const maskSql = (text: string, protectIdentifiers = false, syntax?: MysqlSyntax): string =>
  mapSql(
    text,
    (span) => span,
    (span) =>
      !protectIdentifiers && (span[0] === '"' || span[0] === '`') ? span : ' '.repeat(span.length),
    syntax,
  )

/**
 * Find the first UNIQUE index with a `WHERE` clause.
 *
 * A construct inside a comment or a string literal is ignored — it carries no
 * constraint — while the detail and statement are sliced from the ORIGINAL text,
 * so the author's casing and quoting survive into the refusal. A UNIQUE index
 * with no predicate is not returned: MySQL enforces it exactly as written.
 *
 * @param sql - The migration SQL.
 * @returns The refused index, or null when none is present.
 */
export const findUniquePartialIndex = (sql: string): UniquePartialIndex | null => {
  const masked = maskSql(sql)
  const pattern = new RegExp(CREATE_INDEX.source, 'gi')
  let match: RegExpExecArray | null
  while ((match = pattern.exec(masked))) {
    if (!match[1]) continue
    const rest = match[4] ?? ''
    const where = /\bWHERE\b/i.exec(rest)
    if (!where) continue
    const restStart = match.index + match[0].length - 1 - rest.length
    const statementEnd = match.index + match[0].length
    const predicateStart = restStart + where.index + where[0].length
    const predicate = sql
      .slice(predicateStart, statementEnd - 1)
      .trim()
      .replace(/\s+/g, ' ')
    return {
      detail: `WHERE ${predicate}`,
      statement: sql.slice(match.index, statementEnd).trim(),
    }
  }
  return null
}
