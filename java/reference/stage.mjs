import * as p from '@molecule/api-staging-state'
import { readFile, writeFile } from 'node:fs/promises'
const dir = process.argv[2]
const file = p.statePath(dir)
if (process.argv[3] === 'read') {
  console.log(
    JSON.stringify({ state: await p.loadState(dir), list: await p.listEnvironments(dir) }),
  )
} else {
  const empty = await p.loadState(dir)
  const rows = []
  for (let n = 0; n < 16; n++) {
    const slug = 'test-' + (n % 10)
    const record = {
      slug,
      branch: 'dev/ç' + n,
      driver: 'docker',
      createdAt: '2026-03-01T04:05:06Z',
      updatedAt: '2026-03-04T22:00:00Z',
      urls: { api: 'http://127.0.0.1' },
      ports: { api: 9000 + n, app: 9010 + n, ...(n % 2 ? { db: 9050 + n } : {}) },
      status: n % 3 ? 'running' : 'creating',
      driverMeta: { path: 'path/🎼', flags: [true, false] },
    }
    await p.addEnvironment(dir, record)
    const check = []
    for (let i = 0; i < 20; i++) {
      const range = { start: 9000 + i, end: 9005 + i }
      try {
        check.push({ range, result: await p.allocatePort(dir, range) })
      } catch (e) {
        check.push({ range, error: e.message })
      }
    }
    rows.push({
      record,
      check,
      list: await p.listEnvironments(dir),
      saved: await readFile(file, 'utf8'),
    })
  }
  await p.removeEnvironment(dir, 'test-7')
  const state = await p.loadState(dir)
  await writeFile(file, '{')
  const malformed = await p.loadState(dir)
  await p.saveState(dir, state)
  console.log(JSON.stringify({ file, empty, rows, state, malformed }))
}
