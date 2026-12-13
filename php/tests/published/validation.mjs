import * as api from '@molecule/api-middleware-validation'
const cases = []
for (const [target, schema, data] of [
  [
    'query',
    'paginationSchema',
    [
      {},
      { page: '2', perPage: '60', sort: 'date', extra: true },
      { page: 0, perPage: '120', order: 'ASC' },
      { page: 'abc', perPage: '1.2', sort: 4 },
      { page: '1.5', perPage: 0 },
      { page: null, perPage: '', order: null },
    ],
  ],
  [
    'params',
    'idParamSchema',
    [
      { id: '00000000-0000-0000-0000-000000000000' },
      { id: 'invalid' },
      { id: 4 },
      {},
      { id: '11111111-1234-4234-8234-111111111111', extra: 'ignored' },
    ],
  ],
  [
    'body',
    'searchQuerySchema',
    [{ q: 'example', order: 'asc', page: '3' }, { q: false }, { page: '-1', q: null }],
  ],
]) {
  for (const input of data) {
    const req = { [target]: input }
    const c = { target, schema, input, status: 200 }
    const res = {
      status(n) {
        c.status = n
        return this
      },
      json(body) {
        c.body = body
      },
    }
    api.validate({ [target]: api[schema] })(req, res, () => {
      c.data = req[target]
    })
    cases.push(c)
  }
}
console.log(
  JSON.stringify({
    cases,
    pages: [api.paginated([1, 2], 5, 1, 2), api.paginated([], 0, 1, 10)],
    success: api.success([1]),
    errors: [api.error('bad'), api.error('bad', [])],
  }),
)
