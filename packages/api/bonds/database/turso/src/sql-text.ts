/**
 * SQL text handling: `$N` → `?` placeholder conversion, and recognising a
 * statement that opens a transaction.
 *
 * The scanner and the converter are the sqlite bond's (`sql-code.ts` and
 * `convertPlaceholders` in `@molecule/api-database-sqlite`), copied rather than
 * imported: that package depends on the native `better-sqlite3` driver, which
 * this HTTP-only bond must not install. Keep the two in step — the pool tests
 * exercise the same literal, identifier and comment cases the sqlite bond's do.
 *
 * @module
 */

/**
 * Applies `rewrite` to the executable spans of `sql`, leaving string literals,
 * quoted identifiers and comments verbatim (or mapping them through `quoted`).
 *
 * @param sql - The original SQL.
 * @param rewrite - Rewrites one uninterrupted span of executable SQL.
 * @param quoted - Maps literals, identifiers and comments.
 * @returns The rewritten SQL.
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
    // An empty [] is also PostgreSQL's array type suffix; it quotes nothing.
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

/**
 * Converts PostgreSQL-style `$1, $2, …` placeholders to SQLite `?` and reorders
 * the values to match (repeated and out-of-order `$N` work). SQL that already
 * uses `?` passes its values through 1:1, and SQL with no placeholder drops them.
 *
 * A statement whose placeholders and values disagree is REFUSED, with the
 * contract PostgreSQL enforces at bind time: a `$N` with no value, or a value no
 * `$N` names, would otherwise bind NULL or vanish in silence and return the
 * wrong rows without an error.
 *
 * @param text - SQL with `$N` or `?` placeholders.
 * @param values - Parameter values ordered by `$N` index.
 * @returns The SQL with `?` placeholders and the values in placeholder order.
 * @throws {Error} When `$N` and `?` are mixed, a `$N` has no value, or a value has no `$N`.
 */
export function convertPlaceholders(
  text: string,
  values?: unknown[],
): { text: string; values: unknown[] } {
  const named: number[] = []
  let hasQuestionMark = false
  const convertedText = rewriteSqlCode(text, (code) => {
    hasQuestionMark ||= code.includes('?')
    return code.replace(/(?<![\w$\u0080-\uFFFF])\$(\d+)/g, (_, num: string) => {
      named.push(Number(num))
      return '?'
    })
  })

  if (named.length && hasQuestionMark) {
    throw new Error('Use either $N or ? placeholders in one statement.')
  }
  if (!values?.length) return { text: convertedText, values: [] }
  if (named.length === 0) return { text, values: hasQuestionMark ? values : [] }

  const unbound = [...new Set(named.filter((index) => index < 1 || index > values.length))].sort(
    (a, b) => a - b,
  )
  if (unbound.length > 0) {
    const because =
      unbound[0] < 1 ? 'placeholders are $1-based' : 'every $N placeholder needs a matching value'
    throw new Error(
      `bind message supplies ${values.length} parameters, but the SQL names ${unbound
        .map((index) => `$${index}`)
        .join(', ')} with no value — ${because}. SQL: ${text}`,
    )
  }

  const maxIndex = named.reduce((max, index) => Math.max(max, index), 0)
  if (values.length > maxIndex) {
    const unused = Array.from({ length: values.length - maxIndex }, (_, i) => maxIndex + i + 1)
    const list = unused.map((position) => `value ${position}`).join(', ')
    throw new Error(
      `bind message supplies ${values.length} parameters, but the statement requires only ${maxIndex} — ${list} ${unused.length === 1 ? 'has' : 'have'} no $N placeholder. SQL: ${text}`,
    )
  }

  return { text: convertedText, values: named.map((index) => values[index - 1]) }
}

/**
 * Whether a statement opens a transaction (`BEGIN …` or `SAVEPOINT …`, after
 * any leading comments).
 *
 * @param sql - The statement.
 * @returns `true` when the statement's first keyword is BEGIN or SAVEPOINT.
 */
export function opensTransaction(sql: string): boolean {
  const masked = rewriteSqlCode(
    sql,
    (code) => code,
    (span) => (span.startsWith('--') || span.startsWith('/*') ? ' ' : span),
  )
  return /^\s*(?:BEGIN|SAVEPOINT)\b/i.test(masked)
}
