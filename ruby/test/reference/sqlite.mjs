import {
  convertPlaceholders,
  translateDdlToSqlite,
  normalizeSqliteRows,
  coerceSqliteParam,
} from '@molecule/api-database-sqlite'
const inputs = [
  ['SELECT $2, $1, $2', [1, 2]],
  ["SELECT '$2', $1 -- $3\n/* $3 */", [7]],
  ['SELECT "name$2", [abc$3], $1, $$ text $3 $$', [4]],
  ['SELECT ?, $1', [2, 3]],
  ['SELECT $0, $4, $3', [1]],
  ['SELECT $1', [1, 2]],
  ['SELECT ?', [1]],
  ['SELECT $1', []],
]
const placeholders = inputs.map(([sql, args]) => {
  try {
    return convertPlaceholders(sql, args)
  } catch (e) {
    return e.message
  }
})
const ddl = [
  "CREATE TABLE t (id UUID DEFAULT gen_random_uuid(), created TIMESTAMPTZ DEFAULT now(), n TEXT DEFAULT 'now()'::text);",
  'ALTER TABLE t ADD COLUMN IF NOT EXISTS date TEXT DEFAULT CURRENT_TIMESTAMP; -- now()',
  "CREATE INDEX idx ON t USING gin (v); SELECT 'a'::text[], 'x'::numeric(2,1)",
]
const types = [
  { name: 'active', type: 'bool' },
  { name: 'data', type: 'jsonb' },
]
const rows = normalizeSqliteRows(
  [
    { active: 1, data: '{"x":true}' },
    { active: 0, data: 'broken' },
    { active: null, data: null },
  ],
  types,
)
console.log(
  JSON.stringify({
    inputs,
    placeholders,
    ddl,
    translated: ddl.map(translateDdlToSqlite),
    rows,
    params: [true, false, null, { x: true }, [1, 2]].map(coerceSqliteParam),
  }),
)
