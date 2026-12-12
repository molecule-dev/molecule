import { join } from 'node:path'
import { writeFile } from 'node:fs/promises'
const root = process.argv[2]
const out = {}
for (const kind of ['sqlite', 'postgresql', 'mysql']) {
  const api = await import('@molecule/api-project-archive-external-state-' + kind)
  const create = api['create' + kind[0].toUpperCase() + kind.slice(1) + 'ExternalStateProvider']
  const provider = (paths) => create({ databaseUrls: () => paths, databasePaths: () => paths })
  const input = { projectId: 'test π', workDir: root }
  const spec = { kind: provider([]).kind, cases: [], urls: [] }
  for (const [sources, records] of [
    [[], null],
    [[''], null],
    [null, null],
    [[], [{ id: 'absent' }]],
    [[], [{ id: 'missing', part: 'p' }]],
    ...(kind === 'sqlite' ? [[[join(root, 'absent')], null]] : []),
  ]) {
    try {
      const result = records
        ? await provider(sources).restore({ ...input, records })
        : await provider(sources).capture(input)
      spec.cases.push({ sources, records, result })
    } catch (e) {
      spec.cases.push({ sources, records, error: e.message })
    }
  }
  if (kind !== 'sqlite') {
    for (const url of [
      kind + '://user:p%40ss@localhost:5544/a%20b',
      kind + '://db/demo',
      kind + '://localhost/',
      'bad address',
    ]) {
      try {
        spec.urls.push({ url, connection: api.parseConnection(url) })
      } catch (e) {
        spec.urls.push({ url, error: e.message })
      }
    }
  } else if (process.argv[3]) {
    const db = process.argv[3]
    const p = provider([db])
    const result = await p.capture(input)
    for (const part of result.parts) part.content = Buffer.from(part.content).toString('base64')
    spec.capture = result
    await writeFile(join(root, 'npm.sql'), Buffer.from(result.parts[0].content, 'base64'))
  }
  out[kind] = spec
}
console.log(JSON.stringify(out))
