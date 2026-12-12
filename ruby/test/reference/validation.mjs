import * as api from '@molecule/api-middleware-validation'
const rows = []
for (const [kind, schema, inputs] of [
  [
    'params',
    api.idParamSchema,
    [
      {},
      { id: 'abc' },
      { id: 'c65f9c8d-81f9-7376-93ea-3574d5adbf21', extra: 1 },
      { id: '00000000-0000-0000-0000-000000000000' },
    ],
  ],
  [
    'query',
    api.searchQuerySchema,
    [
      {},
      { q: 'apple', page: '2', perPage: '10', sort: 'name', extra: 1, order: 'asc' },
      { page: '0', perPage: 101, order: 'ASC' },
      { sort: null, q: 123 },
      { page: 'abc', perPage: '1.2' },
      { page: null, perPage: '-1' },
    ],
  ],
  [
    'body',
    api.paginationSchema,
    [
      { page: ' 2 ', q: 'omit' },
      { order: null },
      { page: 1.5 },
      { page: '1e2' },
      { perPage: 'Infinity' },
    ],
  ],
]) {
  for (const input of inputs)
    for (const custom of [false, true]) {
      const req = { [kind]: input }
      let status = 200,
        body
      const res = {
        status(code) {
          status = code
          return this
        },
        json(value) {
          body = value
        },
      }
      const options = custom
        ? { status: 422, body: (errors) => ({ fields: errors.map((e) => e.field) }) }
        : {}
      api.validate({ [kind]: schema }, options)(req, res, () => (body = api.success(req[kind])))
      rows.push({ kind, input, custom, status, body })
    }
}
const responses = [
  api.paginated(['x'], 31, 2, 10),
  api.paginated([], 0, 1, 20),
  api.error('bad'),
  api.error('bad', []),
]
console.log(JSON.stringify({ rows, responses }))
