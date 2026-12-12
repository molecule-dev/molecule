import { setupActivityCapture } from '@molecule/api-activity-capture'
import { bond, get, unbond } from '@molecule/api-bond'
import { hasSink, setSink } from '@molecule/api-activity'
const rows = []
const categories = ['email', 'sms', 'push-notifications', 'webhook', 'channel']
for (const mode of ['off', 'capture', 'tee']) {
  for (const k of [...categories, 'activity-sink']) unbond(k)
  const real = { send: async () => ({ id: 'forwarded', status: 'sent' }) }
  for (const k of categories) if (k !== 'channel' || mode === 'tee') bond(k, real)
  process.env.MOLECULE_ACTIVITY_MODE = mode
  process.env.MOLECULE_ACTIVITY_URL = mode === 'off' ? '' : 'https://example.test/fixture'
  await setupActivityCapture()
  const sink = hasSink()
  const states = categories.map((k) => (!get(k) ? 'missing' : get(k) === real ? 'real' : 'capture'))
  const events = []
  setSink({ record: async (event) => events.push(event.status) })
  const delivery = await get('sms').send('recipient', 'hello')
  rows.push({ mode, sink, states, events, forwarded: delivery.id === 'forwarded' })
}
console.log(JSON.stringify(rows))
