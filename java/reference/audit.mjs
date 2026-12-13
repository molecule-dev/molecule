import * as api from '@molecule/api-audit'
import { createProvider } from '@molecule/api-audit-file'
const directory = process.argv[2]
const out = [api.hasProvider()]
for (const fn of [
  api.getProvider,
  () => createProvider({ filePrefix: '../escape' }),
  () => createProvider({ maxFileSize: 0 }),
]) {
  try {
    fn()
  } catch (e) {
    out.push(e.message)
  }
}
const provider = createProvider({ directory, maxFileSize: 1 })
api.setProvider(provider)
out.push(api.hasProvider(), api.getProvider() === provider)
await api.log({ actor: 'node', action: 'update', resource: 'book', details: { items: [1, 'two'] } })
const options = { page: 2, perPage: 1 }
for (const q of [
  {},
  options,
  { actor: 'java', action: 'create', resource: 'book', resourceId: '1' },
  { resource: 'missing' },
  { startDate: new Date(1), endDate: new Date(1000) },
])
  out.push(await api.query(q))
for (const format of ['csv', 'json']) out.push((await api.auditExport(options, format)).toString())
console.log(JSON.stringify(out))
