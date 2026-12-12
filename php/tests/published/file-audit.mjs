import { createProvider } from '@molecule/api-audit-file'
import { readdir } from 'node:fs/promises'
const directory = process.argv[2]
const api = createProvider({ directory, maxFileSize: 1 })
await api.log({
  actor: 'bob',
  action: 'edit',
  resource: 'task',
  resourceId: 'file',
  details: { title: 'Earth 🌍' },
})
await api.log({ actor: 'carol', action: 'delete', resource: 'user' })
const cases = []
for (const options of [
  {},
  { actor: 'alice' },
  { action: 'delete' },
  { resource: 'task' },
  { resourceId: 'file' },
  { page: 2, perPage: 2 },
  { actor: 'absent' },
  { startDate: new Date('2022-01-01Z'), endDate: new Date('2024-01-01Z') },
]) {
  cases.push({
    options,
    result: await api.query(options),
    csv: (await api.export(options, 'csv')).toString(),
    json: (await api.export(options, 'json')).toString(),
  })
}
const errors = []
for (const options of [
  { filePrefix: '../unsafe' },
  { filePrefix: '.hidden' },
  { maxFileSize: 0 },
]) {
  try {
    createProvider(options)
  } catch (e) {
    errors.push([options, e.message])
  }
}
console.log(JSON.stringify({ cases, errors, files: await readdir(directory) }))
