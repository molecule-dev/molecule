import { bond } from '@molecule/api-bond'
import * as tracking from '@molecule/api-error-tracking'
import { provider } from '@molecule/api-error-tracking-console'
const logs = []
bond(
  'logger',
  Object.fromEntries(
    ['error', 'warn', 'info', 'debug'].map((level) => [
      level,
      (msg, fields) => {
        logs.push([
          level,
          msg,
          {
            ...fields,
            eventId: fields.eventId ? 'uuid' : undefined,
            error: fields.error instanceof Error ? fields.error.message : fields.error,
          },
        ])
      },
    ]),
  ),
)
const data = {}
try {
  tracking.getProvider()
} catch (e) {
  data.missing = e.message
}
data.before = [
  tracking.hasProvider(),
  tracking.getOptionalProvider(),
  tracking.captureException('no'),
  tracking.captureMessage('no'),
  await tracking.flush(),
]
tracking.setProvider(provider)
const context = {
  tags: { key: 'value' },
  extra: { test: 1 },
  request: { url: '/demo' },
  user: { id: 'local' },
  ignored: 1,
}
tracking.setUser({ id: 'session' })
const ids = []
for (const level of ['debug', 'info', 'warning', 'error', 'fatal'])
  ids.push(tracking.captureMessage('hello', level, level === 'error' ? context : undefined))
ids.push(tracking.captureException('bad', context))
tracking.setUser(null)
ids.push(tracking.captureMessage('anonymous'))
data.console = { context, ids, logs: logs.splice(0), flushed: await tracking.flush(1) }
const fail = () => {
  throw Error('offline')
}
tracking.setProvider({ captureMessage: fail, captureException: fail, setUser: fail, flush: fail })
tracking.setUser(null)
data.failed = [
  tracking.captureException('ex'),
  tracking.captureMessage('msg'),
  await tracking.flush(1),
  logs,
]
const now = '2026-03-05T05:07:08.789Z'
globalThis.Date = class extends Date {
  constructor() {
    super(now)
  }
}
for (const kind of ['webhook', 'slack']) {
  const { createProvider } = await import('@molecule/api-notifications-' + kind)
  const rows = []
  for (const status of [0, 200, 204, 400, 503, -1]) {
    const url = status ? 'https://example.test/notify' : ''
    const p = createProvider({ url, webhookUrl: url, secret: status === 204 ? '' : 'fixture' })
    const input = {
      subject: 'Résumé',
      body: 'a/b\n✓',
      ...(status === 204 ? {} : { metadata: { x: true } }),
    }
    const row = { status, input, now, url, name: p.name }
    globalThis.fetch = async (url, { method, headers, body }) => {
      row.request = { url, method, headers, body }
      if (status < 0) throw Error('offline')
      return new Response(null, { status })
    }
    row.result = await p.send(input)
    rows.push(row)
  }
  data[kind] = rows
}
console.log(JSON.stringify(data))
