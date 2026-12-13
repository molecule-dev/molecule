import { text as readStdin } from 'node:stream/consumers'
import { createSqliteExternalStateProvider as sqlite } from '@molecule/api-project-archive-external-state-sqlite'
import { createDuckdbExternalStateProvider as duckdb } from '@molecule/api-project-archive-external-state-duckdb'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
const { kind, paths, root, restore } = JSON.parse(await readStdin(process.stdin))
const input = { projectId: 'tenant', workDir: root }
const make = kind === 'sqlite' ? sqlite : duckdb
const provider = make({ databasePaths: async () => paths })
const partPath = (part) => join(root, encodeURIComponent(part))
if (restore) {
  for (const part of restore.parts)
    await writeFile(partPath(part.path), Buffer.from(part.content, 'base64'))
  await provider.restore({ ...input, records: restore.records, partPath })
  console.log(JSON.stringify({ kind: provider.kind }))
} else {
  const capture = await provider.capture(input)
  const errors = []
  for (const fn of [
    () => make({ databasePaths: () => [join(root, 'absent')] }).capture(input),
    () => make({ databasePaths: () => [''] }).capture(input),
    () => provider.restore({ ...input, records: [{ id: 'unknown', kind }], partPath }),
    () => provider.restore({ ...input, records: [{ id: 'unknown', kind, part: 'db' }], partPath }),
  ]) {
    try {
      await fn()
      errors.push(null)
    } catch (e) {
      errors.push(e.message)
    }
  }
  console.log(
    JSON.stringify({
      records: capture.records,
      parts: capture.parts.map((p) => ({
        ...p,
        content: Buffer.from(p.content).toString('base64'),
      })),
      errors,
    }),
  )
}
