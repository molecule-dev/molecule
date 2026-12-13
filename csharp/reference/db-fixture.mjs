import { text as readStdin } from 'node:stream/consumers'
import { execFileSync } from 'node:child_process'
import { DuckDBInstance } from '@duckdb/node-api'
const { kind, path, create } = JSON.parse(await readStdin(process.stdin))
const sql = create
  ? "create table archive_fixture (id integer primary key, label varchar); insert into archive_fixture values (1,'α'),(2,'β');"
  : 'select label from archive_fixture order by id'
if (kind === 'duckdb') {
  const db = await DuckDBInstance.create(path)
  const connection = await db.connect()
  try {
    if (create) await connection.run(sql)
    else console.log(JSON.stringify((await connection.runAndReadAll(sql)).getRows().flat()))
  } finally {
    connection.closeSync()
    db.closeSync()
  }
} else {
  const text = execFileSync('sqlite3', ['--', path, sql], { encoding: 'utf8' })
  if (!create) console.log(JSON.stringify(text.trim().split('\n')))
}
