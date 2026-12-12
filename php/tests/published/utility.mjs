import * as state from '@molecule/api-staging-state'
import * as search from '@molecule/api-semantic-search'
import { setProvider as setVectors } from '@molecule/api-ai-vector-store'
import { setProvider as setEmbeddings } from '@molecule/api-ai-embeddings'
import { provider } from '@molecule/api-ai-vector-store-memory'
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
const folder = await mkdtemp(join(tmpdir(), 'stage-'))
const stages = []
try {
  const file = state.statePath(folder)
  const record = { slug: 'topic', label: 'test/a ✓', ports: { api: 4210, app: 4212, db: 4215 } }
  for (const [method, ...args] of [
    ['loadState'],
    ['addEnvironment', record],
    ['allocatePort', { start: 4210, end: 4215 }],
    ['allocatePort', { start: 4210, end: 4214 }],
    ['addEnvironment', { slug: 'other', ports: { api: 4214 } }],
    ['listEnvironments'],
    ['getEnvironment', 'topic'],
    ['addEnvironment', { ...record, label: 'changed' }],
    ['removeEnvironment', 'topic'],
    ['getEnvironment', 'topic'],
    ['removeEnvironment', 'other'],
    ['corrupt'],
    ['loadState'],
  ]) {
    const row = { method, args }
    try {
      row.result =
        method === 'corrupt' ? await writeFile(file, '{') : await state[method](folder, ...args)
    } catch (e) {
      row.error = e.message
    }
    row.bytes = await readFile(file, 'utf8').catch(() => null)
    stages.push(row)
  }
} finally {
  await rm(folder, { recursive: true, force: true })
}
const calls = []
const vec = (t) => (t === 'red' ? [1, 0] : t === 'green' ? [0, 1] : [1, 1])
setEmbeddings({
  async embedDocuments(texts) {
    calls.push(['documents', texts])
    return texts.map(vec)
  },
  async embedQuery(query) {
    calls.push(['query', query])
    return vec(query)
  },
  async embed({ input, model }) {
    calls.push([model, input])
    return { embeddings: [input].flat().map(vec) }
  },
})
setVectors(provider)
const searches = []
for (const [method, p] of [
  ['indexDocuments', { documents: [] }],
  [
    'indexDocuments',
    {
      documents: [
        { id: 'a', text: 'red', metadata: { group: 'A' } },
        { id: 'b', text: 'green' },
      ],
    },
  ],
  [
    'indexDocuments',
    { documents: [{ id: 'c', text: 'both', metadata: { group: 'B' } }], model: 'custom' },
  ],
  ['search', { query: 'red', topK: 2 }],
  ['search', { query: 'green', model: 'custom', minScore: 0.9 }],
  ['search', { query: 'red', filter: [{ field: 'group', operator: 'eq', value: 'B' }] }],
  ['removeDocuments', { ids: ['a'] }],
  ['search', { query: 'red' }],
]) {
  const params = { collection: 'colors', ...p }
  searches.push({ method, params, result: await search[method](params) })
}
const logs = []
for (const level of ['trace', 'debug', 'info', 'warn', 'error', 'log'])
  console[level] = (...args) => logs.push([level, ...args])
const logger = await import('@molecule/api-logger-loglevel')
const logging = []
for (const level of ['trace', 'debug', 'info', 'warn', 'error', 'silent']) {
  logger.setLevel(level)
  const name = logger.getLevel()
  const named = logger.createLogger({ name: 'named', level: 'error' })
  for (const method of ['trace', 'debug', 'info', 'warn', 'error']) {
    logger.provider[method](method, 42)
    named[method]('named', method)
  }
  logging.push({ name, logs: logs.splice(0) })
}
process.stdout.write(JSON.stringify({ stages, searches, calls, logging }))
