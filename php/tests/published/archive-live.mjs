import { writeFile } from 'node:fs/promises'
import { text } from 'node:stream/consumers'
const [engine, workDir] = process.argv.slice(2)
const url = (await text(process.stdin)).trim()
const api = await import('@molecule/api-project-archive-external-state-' + engine)
const provider = api[
  'create' + engine[0].toUpperCase() + engine.slice(1) + 'ExternalStateProvider'
]({ databaseUrls: () => [url] })
const { parts, records } = await provider.capture({ projectId: 'test', workDir })
await writeFile(workDir + '/ref.dump', parts[0].content)
console.log(JSON.stringify({ records, meta: parts[0].meta, path: parts[0].path }))
