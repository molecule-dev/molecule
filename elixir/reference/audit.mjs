import { createProvider as file } from '@molecule/api-audit-file'
import { createProvider as database } from '@molecule/api-audit-database'
import { setStore } from '@molecule/api-database'
const [kind, path, actor, mode, raw] = process.argv.slice(2)
const rows = JSON.parse(raw)
const match = (where) => (row) =>
  where.every(({ field, operator, value }) =>
    operator === '='
      ? row[field] === value
      : operator === '>='
        ? row[field] >= value
        : row[field] <= value,
  )
setStore({
  create: async (table, data) => {
    rows.push(data)
    return { data }
  },
  findMany: async (table, { where, orderBy, limit, offset = 0 }) =>
    rows
      .filter(match(where))
      .sort((a, b) => {
        for (const { field, direction } of orderBy)
          if (a[field] !== b[field])
            return (a[field] < b[field] ? -1 : 1) * (direction === 'desc' ? -1 : 1)
        return 0
      })
      .slice(offset, limit === undefined ? undefined : offset + limit),
  count: async (table, where) => rows.filter(match(where)).length,
})
const provider = kind === 'file' ? file({ directory: path, maxFileSize: 100 }) : database()
if (mode === 'seed') {
  await provider.log({
    actor,
    action: 'create',
    resource: 'post',
    resourceId: '1',
    details: { text: 'line\n"quoted"' },
    ip: '::1',
    userAgent: 'test,client',
  })
  console.log(JSON.stringify(rows))
} else {
  const all = await provider.query({ actor })
  const date = new Date(all.data[0].timestamp)
  const output = []
  for (const query of [
    { actor },
    { actor, page: 2, perPage: 1 },
    { actor, resourceId: '1', resource: 'post' },
    { actor, action: 'delete' },
    { actor, resource: 'other' },
    { actor, startDate: date, endDate: date },
    { actor, endDate: new Date(0) },
  ]) {
    output.push({
      query,
      result: await provider.query(query),
      json: (await provider.export(query, 'json')).toString(),
      csv: (await provider.export(query, 'csv')).toString(),
    })
  }
  console.log(JSON.stringify(output))
}
