/**
 * Apply a rewrite to SQL between literals, identifiers and comments. The
 * SQLite bond accepts both native SQLite SQL and PostgreSQL migration SQL.
 *
 * @param sql - The original SQL.
 * @param rewrite - Rewrites one uninterrupted span of executable SQL.
 * @param quoted - Maps literals, identifiers and comments when masking SQL.
 * @returns The translated SQL, preserving quoted and commented text verbatim.
 */
export function rewriteSqlCode(
  sql: string,
  rewrite: (code: string) => string,
  quoted: (span: string) => string = (span) => span,
): string {
  const delimiter = /['"\x60[]|--|\/\*|\$(?:[A-Za-z_\u0080-\uFFFF][\w\u0080-\uFFFF]*)?\$/g
  let output = ''
  let start = 0
  for (let match = delimiter.exec(sql); match; match = delimiter.exec(sql)) {
    const token = match[0]
    let end = delimiter.lastIndex
    // An empty [] is also PostgreSQL's array type suffix; it contains no
    // quoted text that needs protecting.
    if (token === '[' && sql[end] === ']') continue
    if (token === '--') {
      const newline = sql.indexOf('\n', end)
      end = newline < 0 ? sql.length : newline
    } else if (token === '/*' || token === '[' || token.startsWith('$')) {
      // A dollar sign inside an unquoted identifier is part of its name.
      if (token.startsWith('$') && /[\w$\u0080-\uFFFF]/.test(sql[match.index - 1] ?? '')) continue
      const close = token === '/*' ? '*/' : token === '[' ? ']' : token
      const closing = sql.indexOf(close, end)
      end = closing < 0 ? sql.length : closing + close.length
    } else {
      // Single/double/backtick quotes escape themselves by doubling. Only
      // PostgreSQL's E'...' extension treats backslashes as escapes.
      const escaped =
        token === "'" &&
        /[Ee]/.test(sql[match.index - 1] ?? '') &&
        !/[\w$\u0080-\uFFFF]/.test(sql[match.index - 2] ?? '')
      while (end < sql.length) {
        if (escaped && sql[end] === '\\') {
          end = Math.min(end + 2, sql.length)
          continue
        }
        if (escaped && sql[end] !== token) {
          end++
          continue
        }
        const closing = sql.indexOf(token, end)
        end = closing < 0 ? sql.length : closing + 1
        if (sql[end] !== token) break
        end++
      }
    }
    output += rewrite(sql.slice(start, match.index)) + quoted(sql.slice(match.index, end))
    start = end
    delimiter.lastIndex = end
  }
  return output + rewrite(sql.slice(start))
}

/** Mask protected spans while retaining the offsets of SQL tokens. */
export function maskSql(sql: string, keepSimpleIdentifiers = false): string {
  return rewriteSqlCode(
    sql,
    (code) => code,
    (span) => {
      if (keepSimpleIdentifiers && /^(?:"\w+"|\x60\w+\x60)$/.test(span)) return span
      return ' '.repeat(span.length)
    },
  )
}
