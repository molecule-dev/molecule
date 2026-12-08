import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { gunzipSync } from 'node:zlib'

import { PGlite } from '@electric-sql/pglite'

const [file] = process.argv.slice(1)
const contents = gunzipSync(await readFile(file), { maxOutputLength: 128 * 1024 * 1024 })
const db = await PGlite.create({ loadDataDir: new Blob([contents]) })
try {
  const result = await db.query('SELECT label FROM rust_archive_items')
  assert.deepEqual(result.rows, [{ label: 'rust-pglite-item' }])
} finally {
  await db.close()
}
