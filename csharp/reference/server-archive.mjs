import { text as readStdin } from 'node:stream/consumers'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
const { kind, url, root, restore } = JSON.parse(await readStdin(process.stdin))
const { createPostgresqlExternalStateProvider, createMysqlExternalStateProvider, parseConnection } =
  await import('@molecule/api-project-archive-external-state-' + kind)
const create =
  kind === 'mysql' ? createMysqlExternalStateProvider : createPostgresqlExternalStateProvider
const provider = create({ databaseUrls: async () => [url] })
const partPath = (part) => join(root, encodeURIComponent(part))
const input = { projectId: 'tenant', workDir: root }
if (restore) {
  for (const part of restore.parts)
    await writeFile(partPath(part.path), Buffer.from(part.content, 'base64'))
  await provider.restore({ ...input, records: restore.records, partPath })
  console.log(JSON.stringify({ kind: provider.kind }))
} else {
  const capture = await provider.capture(input)
  const errors = [],
    parsed = []
  for (const text of [
    'invalid',
    kind + '://localhost/',
    kind + '://localhost/app',
    kind + '://a%40b:fixture%23only@localhost:7777/customer%20name',
    kind + '://user@host/example?sslmode=require',
  ]) {
    try {
      parsed.push({ text, result: parseConnection(text) })
    } catch (e) {
      parsed.push({ text, error: e.message })
    }
  }
  for (const fn of [
    () => create({ databaseUrls: () => [''] }).capture(input),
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
      parsed,
    }),
  )
}
