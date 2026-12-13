import { text as readStdin } from 'node:stream/consumers'
import {
  taskRouter,
  listTasksForOwner,
  createTaskForOwner,
  updateTaskForOwner,
  deleteTaskForOwner,
} from '@molecule/api-resource-task'
import { setStore } from '@molecule/api-database'
import { addTranslations } from '@molecule/api-i18n'
import { randomUUID } from 'node:crypto'
const { user, other } = JSON.parse(await readStdin(process.stdin))
const items = new Map()
const normDate = (v) => (typeof v === 'string' && v.length >= 10 ? v.slice(0, 10) : v)
setStore({
  findById: (_, id) => items.get(id),
  findMany: (_, options) => {
    const { where, orderBy, limit, offset = 0 } = options
    const match = (row) =>
      where.every(({ field, operator, value }) => {
        if (operator === 'is_not_null') return row[field] != null
        if (operator === 'is_null') return row[field] == null
        const lhs = field === 'due_date' ? normDate(row[field]) : row[field]
        const rhs = field === 'due_date' ? normDate(value) : value
        return lhs === rhs
      })
    const sorted = [...items.values()].filter(match)
    for (const { field, direction } of [...orderBy].reverse())
      sorted.sort((a, b) => (a[field] - b[field]) * (direction === 'asc' ? 1 : -1))
    return sorted.slice(offset, limit ? offset + limit : undefined)
  },
  create: (_, input) => {
    const data = {
      id: randomUUID(),
      ...input,
      due_date: normDate(input.due_date),
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    }
    items.set(data.id, data)
    return { data, affected: 1 }
  },
  updateById: (_, id, input) => {
    const data = items.get(id)
    const normalized =
      'due_date' in input ? { ...input, due_date: normDate(input.due_date) } : input
    Object.assign(data, normalized, { updated_at: new Date().toISOString() })
    return { data, affected: 1 }
  },
  deleteById: (_, id) => ({ affected: Number(items.delete(id)) }),
})

const rows = []
async function run(method, input = {}, id, who = user) {
  const path = id === 'reorder' ? '/reorder' : id ? '/:id' : '/'
  const route = taskRouter.stack.find(
    (l) => l.route?.path === path && l.route.methods[method.toLowerCase()],
  ).route
  const record = { method, who, op: method + path, input: structuredClone(input), id, status: 200 }
  const req = { body: input, query: input, params: { id } }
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
  for (const layer of route.stack) {
    let proceed = false
    await layer.handle(req, res, () => {
      proceed = true
    })
    if (!proceed) break
  }
  rows.push(record)
  return record.body?.id
}

for (const input of [
  {},
  [],
  null,
  { title: '' },
  { title: 1, priority: 1.2, description: null },
  { title: 'ok', description: 'd'.repeat(10001) },
  { title: 't', due_date: '2025-02-29', priority: 0, parent_id: 'invalid' },
  { title: 'x'.repeat(1001), priority: 5, position: '1' },
  { title: 'x', due_date: 'bad' },
  { title: 't', recurrence_rule: 0, due_time: true },
])
  await run('POST', input)

for (const input of [
  { completed: 'maybe', filter: 'bad', offset: 'no', limit: '501' },
  { limit: '0', offset: '-1' },
  { limit: 'Infinity' },
  { limit: '-Infinity' },
  { limit: ['1', '2'] },
  { parent_id: ['a', 'b'] },
  { filter: ['today', 'upcoming'] },
  { completed: ['true', 'false'] },
  { parent_id: 'bad', due_date: '2025-04-31' },
])
  await run('GET', input)

for (const input of [{}, [], null, { tasks: [] }, { tasks: [{ id: 'bad', position: '3' }, {}] }])
  await run('POST', input, 'reorder')

await run('POST', {}, undefined, null)
await run('GET', {}, undefined, null)
await run('POST', { title: 'x' }, undefined, null)
await run(
  'POST',
  { tasks: [{ id: '00000000-0000-4000-8000-000000000001', position: 1 }] },
  'reorder',
  null,
)

const id = await run('POST', { title: 't1', extra: 'ignored', is_completed: true })
const otherId = await run('POST', { title: 'other' }, undefined, other)
const today = new Date().toISOString().slice(0, 10)
const child = await run('POST', {
  title: 't2',
  parent_id: id,
  description: 'details',
  due_date: today + 'T15:30:00.000Z',
  recurrence_rule: 'every 3 days',
  due_time: '10:00',
  priority: 3,
  position: -5.2,
})
const third = await run('POST', { title: 't3', due_date: '2024-02-29', priority: 3, position: 0.1 })

for (const who of [null, other])
  for (const method of ['GET', 'PUT', 'DELETE']) await run(method, {}, id, who)

for (const recurrence_rule of ['EVERY 1 WEEK', 'every 2 months', 'every 3 years', 'annual', null])
  await run('PUT', { recurrence_rule }, id)

await run('PUT', { is_completed: 'true' }, id)
await run('PUT', { is_completed: true, priority: 1 }, id)
await run('PUT', { is_completed: true, title: 'revised' }, id)

for (const input of [
  {},
  { limit: '1', offset: '1' },
  { limit: '0x1', offset: '0b0' },
  { limit: '0b1', offset: '0x0' },
  { completed: 'true' },
  { completed: 'Off' },
  { completed: '1' },
  { completed: 'enabled' },
  { parent_id: id },
  { filter: 'today' },
  { filter: 'upcoming' },
  { due_date: today },
  { filter: 'today', completed: 'yes' },
])
  await run('GET', input)

await run(
  'POST',
  {
    tasks: [
      { id: child, position: 4 },
      { id: otherId, position: 1 },
      { id: third, position: 2 },
      { id: third, position: -6 },
    ],
  },
  'reorder',
)
await run('GET')
await run('GET', {}, undefined, other)
await run('PUT', { is_completed: false }, id)
await run('PUT', { parent_id: null, due_time: null, due_date: null }, child)
await run('GET', {}, child)
for (const method of ['DELETE', 'GET', 'PUT', 'DELETE']) await run(method, {}, id)

// Pure service checks: listTasksForOwner({ parent_id: null }) + updateTaskForOwner({ description: null })
const sub = await createTaskForOwner(user, { title: 'sub', parent_id: third, description: 'temp' })
const topLevelCount = (await listTasksForOwner(user, { parent_id: null })).length
const clearedSub = await updateTaskForOwner(sub.id, user, { description: null })
await deleteTaskForOwner(sub.id, user)

// I18n override check
addTranslations('en', {
  'task.notFound': 'Custom missing task',
  'resource.error.unauthorized': 'Custom login required',
})
const i18nRows = []
const beforeI18n = rows.length
await run('GET', {}, id, user)
await run('GET', {}, undefined, null)
i18nRows.push(...rows.splice(beforeI18n))

console.log(
  JSON.stringify({
    rows,
    service: {
      topLevelCount,
      clearedDescription: clearedSub?.description ?? null,
    },
    i18nRows: i18nRows.map((r) => ({ status: r.status, body: r.body })),
  }),
)
