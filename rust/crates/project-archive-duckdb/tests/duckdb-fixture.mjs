import assert from 'node:assert/strict'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'

import { DuckDBInstance } from '@duckdb/node-api'

const [action, filename, manifest] = process.argv.slice(1)
if (action === 'capture-reference' || action === 'restore-reference') {
  const { createDuckdbExternalStateProvider } =
    await import('@molecule/api-project-archive-external-state-duckdb')
  const run = { projectId: 'rust-duckdb', workDir: dirname(filename) }
  const provider = createDuckdbExternalStateProvider({ databasePaths: () => [filename] })
  assert.equal(provider.kind, 'duckdb')
  if (action === 'capture-reference') {
    const { records, parts } = await provider.capture(run)
    assert.equal(parts.length, 1)
    const [part] = parts
    await mkdir(dirname(manifest), { recursive: true })
    await writeFile(join(dirname(manifest), 'rust-main-copy'), part.content)
    await writeFile(
      manifest,
      JSON.stringify({ records, path: part.path, kind: part.kind, meta: part.meta }),
    )
  } else {
    const { records, path } = JSON.parse(await readFile(manifest, 'utf8'))
    await provider.restore({
      ...run,
      records,
      partPath(part) {
        assert.equal(part, path)
        return join(dirname(manifest), 'rust-main-copy')
      },
    })
  }
} else {
  const database = await DuckDBInstance.create(filename)
  const connection = await database.connect()
  try {
    if (action === 'seed') {
      await connection.run('CREATE TABLE rust_items (value INTEGER PRIMARY KEY)')
      await connection.run('INSERT INTO rust_items VALUES (42), (91)')
      await connection.run('CHECKPOINT')
    } else {
      assert.equal(action, 'verify')
      const result = await connection.runAndReadAll('SELECT value FROM rust_items ORDER BY value')
      assert.deepEqual(result.getRows(), [[42], [91]])
    }
  } finally {
    connection.closeSync()
    database.closeSync()
  }
}
