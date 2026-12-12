import * as api from '@molecule/api-middleware-validation'
const traces = []
const samples = [
  {},
  null,
  [],
  { unknown: 1 },
  { sort: 'x', order: 'asc', q: 'find', perPage: '10', page: '2' },
  { page: '1.2', perPage: '500', order: 'ASC', sort: null, q: 1 },
  { page: 'bad', perPage: 0 },
  { page: null, perPage: '-1' },
  { page: '9007199254740992' },
  { page: 'Infinity' },
  { page: '-9007199254740992', perPage: '9007199254740992' },
]
for (const value of [
  false,
  true,
  'true',
  '0x10',
  '0o12',
  '0b11',
  '0',
  '',
  ' 2.0e1 ',
  '2.5',
  '-Infinity',
  {},
  ['2'],
  ['2', '3'],
  [true],
  100,
  101,
])
  samples.push({ page: value, perPage: value })
function run(kind, input, custom = false) {
  const request = structuredClone(input)
  let status = 200,
    response = null,
    next = false
  const res = {
    status(n) {
      status = n
      return this
    },
    json(body) {
      response = body
    },
  }
  const opts = custom
    ? { status: 422, body: (issues) => ({ fields: issues.map((i) => i.field) }) }
    : {}
  const handler =
    kind === 'query'
      ? api.validateQuery(api.searchQuerySchema, opts)
      : kind === 'params'
        ? api.validateParams(api.idParamSchema, opts)
        : kind === 'body'
          ? api.validateBody(api.paginationSchema, opts)
          : api.validate(
              {
                body: api.paginationSchema,
                params: api.idParamSchema,
                query: api.searchQuerySchema,
              },
              opts,
            )
  handler(request, res, () => {
    next = true
  })
  traces.push({ kind, input, custom, result: [request, status, response, next] })
}
for (const input of samples) {
  run('query', { query: input })
  run('body', { body: input }, true)
}
for (const id of [
  null,
  1,
  {},
  true,
  '',
  '00000000-0000-0000-0000-000000000000',
  'ffffffff-ffff-ffff-ffff-ffffffffffff',
  'e708f789-9b73-4c98-aad0-15e28a50ae17',
  'e708f789-9b73-0c98-aad0-15e28a50ae17',
  undefined,
]) {
  run('params', { params: { id, remove: true } })
  run('all', { body: { page: '2' }, params: { id }, query: { page: 0 } })
}
console.log(
  JSON.stringify({
    traces,
    helpers: [
      api.paginated(['x'], 21, 1, 20),
      api.paginated([], 0, 1, 20),
      api.success('ok'),
      api.error('bad'),
      api.error('bad', [{ field: 'a', message: 'b' }]),
    ],
  }),
)
