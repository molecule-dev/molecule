import * as projects from '@molecule/api-resource-project'
import { setStore } from '@molecule/api-database'
import { readFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import '@molecule/api-resource-user'
const { user, other } = JSON.parse(readFileSync(0, 'utf8'))
const items = []
const matches = (conditions) => (item) =>
  conditions.every(({ field, value }) => item[field] === value)
function parse(row) {
  for (const property of ['settings', 'packages', 'brandingSpec', 'envVars'])
    if (typeof row[property] === 'string') row[property] = JSON.parse(row[property])
  return row
}
setStore({
  findOne: (_, where) => items.find(matches(where)),
  findById: (_, id) => items.find((item) => item.id === id),
  findMany: (_, options) => items.filter(matches(options.where)).reverse(),
  create: (_, input) => {
    const data = parse({
      id: randomUUID(),
      ...input,
      templateSlug: null,
      brandingSpec: null,
      sandboxId: null,
      lastActiveAt: null,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    })
    items.push(data)
    return { data, affected: 1 }
  },
  updateById: (_, id, input) => {
    const data = items.find((r) => r.id === id)
    Object.assign(data, parse(input))
    return { data, affected: 1 }
  },
  deleteById: (_, id) => {
    items.splice(
      items.findIndex((r) => r.id === id),
      1,
    )
    return { affected: 1 }
  },
})
const rows = []
async function run(op, input = {}, who = user, id) {
  const route = projects.routes.find((r) => r.handler === op)
  const record = { op, method: route.method.toUpperCase(), input, who, id, status: 200 }
  const req = { body: input, params: { id } }
  const res = {
    locals: { session: who ? { userId: who } : undefined },
    status(code) {
      record.status = code
      return this
    },
    json(body) {
      record.body = structuredClone(body)
    },
    end() {},
  }
  let permitted = !id
  if (id)
    await projects.authUser(req, res, () => {
      permitted = true
    })
  if (permitted) await projects[op](req, res)
  rows.push(record)
  return record.body?.id
}
await run('list', {}, null)
await run('create', {}, null)
for (const input of [{}, { name: 'only' }, { name: 'test', projectType: 'invalid' }])
  await run('create', input)
const id = await run('create', {
  name: 'My Project',
  projectType: 'app',
  framework: 'react',
  packages: ['demo'],
})
await run('create', { name: 'My Project', projectType: 'api' }, other)
for (const type of ['api', 'full-stack', 'static', 'status-page', 'status-page-edge'])
  await run('create', { name: 'Another ' + type, projectType: type })
await run('list')
await run('list', {}, other)
for (const who of [null, other])
  for (const op of ['read', 'update', 'del']) await run(op, {}, who, id)
await run('read', {}, user, id)
await run(
  'update',
  {
    name: 'Updated',
    userId: other,
    slug: 'overridden',
    settings: { a: true, b: 2 },
    envVars: { COLOR: 'blue' },
    templateSlug: 'demo',
  },
  user,
  id,
)
await run(
  'update',
  {
    framework: 'vue',
    packages: ['new'],
    brandingSpec: { logoSize: 42 },
    settings: { a: false },
    envVars: { LANG: 'en' },
    sandboxId: 'sandbox',
    sandboxStatus: 'running',
  },
  user,
  id,
)
await run('read', {}, user, id)
await run('del', {}, user, id)
await run('read', {}, user, id)
console.log(JSON.stringify(rows))
