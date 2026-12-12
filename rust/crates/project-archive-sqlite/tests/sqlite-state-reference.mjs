import assert from 'node:assert/strict'
import { mkdir, writeFile } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { pathToFileURL } from 'node:url'

const [modulePath, workDir, source, rustDump] = process.argv.slice(2)
assert.ok(basename(workDir).startsWith('rust-') && basename(source).startsWith('rust-'))
const { createSqliteExternalStateProvider } = await import(pathToFileURL(modulePath))
const provider = createSqliteExternalStateProvider({
  databasePaths(projectId) {
    assert.equal(projectId, 'rust-project')
    return [source]
  },
})
const part = `database/sqlite/${encodeURIComponent(source)}.sql`
await provider.restore({
  projectId: 'rust-project',
  records: [{ kind: 'sqlite', id: source, part }],
  partPath(name) {
    assert.equal(name, part)
    return rustDump
  },
})

const captureDir = join(workDir, 'rust-node-capture')
await mkdir(captureDir)
const capture = await provider.capture({ projectId: 'rust-project', workDir: captureDir })
assert.equal(capture.parts.length, 1)
assert.deepEqual(capture.records, [{ kind: 'sqlite', id: source, part }])
const [snapshot] = capture.parts
assert.deepEqual(snapshot.meta, { engine: 'sqlite', source })
assert.equal(snapshot.kind, 'database')
assert.equal(snapshot.path, part)
await writeFile(join(workDir, 'rust-node-dump.sql'), snapshot.content, { mode: 0o600 })
process.stdout.write(snapshot.path)
