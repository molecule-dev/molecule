import { createDatabasePool } from '@molecule/api-database-d1'
const queries = [
  ['SELECT ?', [3]],
  ['SELECT $2,$1,$2', ['a', 2]],
  ['select $1', [true]],
  ['select $1', [false]],
  ['select $1', [null]],
  ['select $1', [{ x: 'a', z: false }]],
  ['SELECT $1', [[1, 2]]],
  ['SELECT $2,$0,$2', [1]],
  ['select $1', [1, 2, 3]],
  ['select $2', [1]],
  ['SELECT $1,?', [1]],
  ['SELECT $1', []],
  ['UPDATE x set a=?', [3]],
  ['SELECT 1', [1]],
  ['SELECT foo$1,bar$2', [1, 2]],
  ['FAIL   query\n with many    spaces $1', [1]],
  ['FAIL ' + 'z'.repeat(208), []],
]
for (const text of [
  "'$2?'",
  '"$2?"',
  "'a''$2?'",
  '[$2?]',
  '$$ ? $2 $$',
  '$tag$ ? $2 $tag$',
  '/* $2 ? */',
  '-- $2 ?\n',
])
  queries.push(['SELECT ' + text + ' , $1', [31]])
const rows = []
for (const [sql, values] of queries)
  for (const mode of [0, 1, 2, 3]) {
    const calls = []
    const database = {
      prepare(text) {
        return {
          bind(...args) {
            calls.push([text, args])
            return {
              async all() {
                if (text.startsWith('FAIL')) throw Error('rejected')
                return [
                  {},
                  { results: [{ x: 1 }], meta: { changes: 9 } },
                  { results: [], meta: { changes: 2 } },
                  { results: [{ x: 2 }, { x: 3 }] },
                ][mode]
              },
            }
          },
        }
      },
    }
    const pool = createDatabasePool({ database })
    const connection = await pool.connect()
    const row = { sql, values, mode, calls }
    try {
      row.result = await (mode % 2 ? connection : pool).query(sql, values)
    } catch (e) {
      row.error = e.message
      row.statement = e.sql
    }
    connection.release()
    await pool.end()
    rows.push(row)
  }
let missing
try {
  createDatabasePool({})
} catch (e) {
  missing = e.message
}
console.log(JSON.stringify({ rows, missing }))
