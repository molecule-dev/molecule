import * as api from '@molecule/api-error-tracking'
import { provider } from '@molecule/api-error-tracking-console'
import { bond } from '@molecule/api-bond'
import { strict as assert } from 'node:assert'
const out = []
let last
bond(
  'logger',
  Object.fromEntries(
    ['warn', 'error', 'info', 'debug'].map((level) => [
      level,
      (msg, { eventId, ...fields }) => {
        last = eventId
        if (fields.error instanceof Error) fields.error = fields.error.message
        out.push([level, msg, fields])
      },
    ]),
  ),
)
out.push(
  api.hasProvider(),
  api.getOptionalProvider(),
  api.captureException('error'),
  api.captureMessage('hello'),
  await api.flush(),
)
try {
  api.getProvider()
} catch (e) {
  out.push(e.message)
}
api.setProvider(provider)
out.push(api.hasProvider(), api.getProvider() === provider)
api.setUser({ id: 'u' })
for (const level of [undefined, 'fatal', 'error', 'warning', 'info', 'debug']) {
  assert.equal(api.captureMessage('message', level), last)
  assert.match(last, /^[a-f0-9-]{36}$/)
}
assert.equal(
  api.captureException('issue', {
    user: { id: 'b' },
    tags: { type: 1 },
    extra: { active: true },
    request: { method: 'GET', url: '/x' },
  }),
  last,
)
api.setUser(null)
api.captureMessage('clear')
out.push(await api.flush(100))
function fail() {
  throw new Error('offline')
}
api.setProvider({ captureException: fail, captureMessage: fail, setUser: fail, flush: fail })
api.setUser(null)
out.push(api.captureException('x'), api.captureMessage('y'), await api.flush(1))
console.log(JSON.stringify(out))
