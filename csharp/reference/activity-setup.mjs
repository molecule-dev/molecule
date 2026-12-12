import { setupActivityCapture } from '@molecule/api-activity-capture'
import { bond, get, unbond } from '@molecule/api-bond'
import { hasSink } from '@molecule/api-activity'
const rows = []
for (const mode of ['unset', 'intercept', 'tee']) {
  delete process.env.MOLECULE_ACTIVITY_URL
  delete process.env.MOLECULE_VAULT_TOKEN
  if (mode !== 'unset') process.env.MOLECULE_ACTIVITY_URL = 'https://invalid.example'
  process.env.MOLECULE_ACTIVITY_MODE = mode
  const posted = []
  globalThis.fetch = async (_, options) => {
    posted.push(JSON.parse(options.body))
    return new Response(null, { status: 204 })
  }
  let calls = 0
  const real = {
    send: async (to) => {
      calls++
      return { id: to, status: 'sent', to }
    },
  }
  unbond('activity-sink')
  for (const category of ['sms', 'webhook', 'channel', 'email']) bond(category, real)
  await setupActivityCapture()
  const wrapped = ['sms', 'webhook', 'channel', 'email'].map((name) => get(name) !== real)
  const result = await get('sms').send('single', 'hello')
  rows.push({
    mode,
    wrapped,
    hasSink: hasSink(),
    calls,
    result,
    posted,
    absent: !get('push-notifications'),
  })
}
process.stdout.write(JSON.stringify(rows))
