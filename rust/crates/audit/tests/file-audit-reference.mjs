import { pathToFileURL } from 'node:url'

const [entry, directory] = process.argv.slice(2)
const { createProvider } = await import(pathToFileURL(entry).href)
const provider = createProvider({ directory, maxFileSize: 1, filePrefix: 'rust-audit' })
const query = { resource: 'rust-audit-interop' }
const native = await provider.query({ ...query, actor: 'rust-native' })
if (native.total !== 1) throw new Error('Expected one native audit record')
await provider.log({
  ...query,
  actor: 'rust-node',
  action: 'update',
  details: { marker: 'rust-value' },
})
const full = await provider.query(query)
const page = await provider.query({ ...query, page: 2, perPage: 2 })
const atLegacyDate = await provider.query({
  ...query,
  actor: 'rust-legacy',
  action: 'read',
  resourceId: 'rust-legacy-id',
  startDate: new Date('2020-01-01T00:00:00.000Z'),
  endDate: new Date('2020-01-01T00:00:00.000Z'),
})
const jsonExport = JSON.parse((await provider.export(query, 'json')).toString('utf8'))
const csvExport = (await provider.export(query, 'csv')).toString('utf8')
process.stdout.write(JSON.stringify({ full, page, atLegacyDate, jsonExport, csvExport }))
