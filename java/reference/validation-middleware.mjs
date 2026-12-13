import * as api from '@molecule/api-middleware-validation'
const values = [
  {},
  null,
  [],
  { id: '00000000-0000-0000-0000-000000000000' },
  { id: 'ffffffff-ffff-ffff-ffff-ffffffffffff' },
  { id: '0190f182-6f67-74ea-ab92-ce4a32273c21' },
  { id: '0190f182-6f67-94ea-ab92-ce4a32273c21' },
  { id: '123' },
  { id: 12 },
  { page: '3', perPage: '10', sort: 'name', order: 'asc', q: 'a', extra: 1 },
  { page: '1.2', perPage: 1000, order: 'x', q: [], sort: false },
]
for (const value of [
  0,
  -5,
  1.25,
  101,
  '',
  'abc',
  'Infinity',
  '9007199254740992',
  ' 4 ',
  '1e2',
  '0x10',
  true,
  false,
  [],
  [1],
  null,
  {},
])
  values.push({ page: value, perPage: value })
const rows = []
for (const [part, name] of [
  ['params', 'idParamSchema'],
  ['body', 'paginationSchema'],
  ['query', 'searchQuerySchema'],
]) {
  for (const value of values)
    for (const custom of [true, false]) {
      const req = { [part]: value }
      let response
      const res = {
        status(status) {
          response = { status }
          return this
        },
        json(body) {
          response.body = body
        },
      }
      const options = custom ? { status: 422, body: (errors) => ({ issues: errors }) } : undefined
      const handler = custom
        ? api.validate({ [part]: api[name] }, options)
        : api['validate' + part[0].toUpperCase() + part.slice(1)](api[name])
      handler(req, res, () => {
        response = { next: req[part] }
      })
      rows.push({ part, value, custom, response })
    }
}
const helpers = [
  api.success(null),
  api.success('done'),
  api.error('bad'),
  api.error('bad', []),
  api.error('bad', [{ field: 'x', message: 'no' }]),
]
for (const total of [0, 1, 20, 21, 55])
  for (const page of [1, 2, 3]) helpers.push(api.paginated(['a'], total, page, 20))
console.log(JSON.stringify({ helpers, rows }))
