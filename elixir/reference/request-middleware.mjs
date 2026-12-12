import { bond } from '@molecule/api-bond'
import { setLevel, setLogger } from '@molecule/api-logger'
import { createAnalyticsMiddleware } from '@molecule/api-middleware-analytics'
import { createRequestLoggingMiddleware } from '@molecule/api-middleware-request-logging'
import * as v from '@molecule/api-middleware-validation'
const requests = []
const validation = []
let now = 1000
Date.now = () => now
let events
bond('analytics', {
  track: async (event) => {
    events.push(event)
    if (event.properties.status === 503) throw 'failed'
  },
})
setLevel('trace')
setLogger(
  Object.fromEntries(
    ['info', 'debug', 'warn', 'error', 'trace'].map((level) => [
      level,
      (...args) => events.push([level, ...args]),
    ]),
  ),
)
for (const [path, status, excludePaths] of [
  ['/health', 200],
  ['/health', 201, []],
  ['/private', 403],
  ['/ignored', 500, ['/ignored']],
  ['/items', 503],
  ['/home', 302],
  ['/users', 400],
  ['/fail', 500],
]) {
  events = []
  const req = { method: 'POST', path, url: path + '?secret=hidden' }
  const callbacks = []
  const res = { on: (ev, cb) => callbacks.push(cb), statusCode: status }
  const opts = {
    excludePaths,
    baseFields: { region: 'us' },
    resolveFields: () => {
      if (status === 500) throw Error('offline')
      return { region: 'eu', tenant: 123 }
    },
  }
  for (const middleware of [createAnalyticsMiddleware(opts), createRequestLoggingMiddleware(opts)])
    middleware(req, res, () => {})
  now += 37
  for (const cb of callbacks) cb()
  await new Promise((resolve) => setImmediate(resolve))
  requests.push({ path, status, excludePaths, events })
}
for (const [name, schema, source, inputs] of [
  [
    'id',
    v.idParamSchema,
    'params',
    [
      {},
      { id: null },
      { id: 'invalid' },
      { id: '00000000-0000-0000-0000-000000000000' },
      { id: 'A1F79018-7127-4DB0-9891-C5C64EE10BAA', unknown: 'drop' },
      { id: 'aa7bf11f-fe10-9090-bbfd-6c77cbbe093a' },
    ],
  ],
  [
    'pagination',
    v.paginationSchema,
    'query',
    [
      {},
      { page: '1', order: 'asc', sort: 'created', perPage: '100', q: 'drop' },
      { page: '0', perPage: 101, sort: false, order: 'no' },
    ],
  ],
  [
    'search',
    v.searchQuerySchema,
    'body',
    [
      { q: 'abc', extra: 1 },
      { q: null, sort: 3, order: null },
      { page: 1.9, perPage: 'not-a-number' },
      ...[
        '2..',
        '0x-2',
        '2.e1',
        '1e400',
        '.5',
        '2.',
        '0x10',
        '0b11',
        '1e2',
        -2,
        '-Infinity',
        null,
        true,
        false,
        [],
        [1],
        '',
        '3.7',
        'NaN',
        '9007199254740992',
      ].map((x) => ({ page: x, perPage: x })),
    ],
  ],
]) {
  for (const input of inputs) {
    const req = { [source]: input }
    const row = { name, source, input }
    const res = {
      status(n) {
        row.status = n
        return this
      },
      json(body) {
        row.body = body
      },
    }
    v.validate({ [source]: schema })(req, res, () => (row.result = req[source]))
    validation.push(row)
  }
}
console.log(
  JSON.stringify({
    requests,
    validation,
    helpers: [
      v.success(1),
      v.error('bad'),
      v.error('bad', []),
      v.paginated([], 0, 1, 20),
      v.paginated(['x'], 21, 1, 20),
    ],
  }),
)
