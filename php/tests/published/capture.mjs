import { text as readStdin } from 'node:stream/consumers'
import { bond, get } from '@molecule/api-bond'
import { setSink } from '@molecule/api-activity'
import { setupActivityCapture } from '@molecule/api-activity-capture'
import { createEmailCaptureProvider } from '@molecule/api-emails-capture'
import { createSMSCaptureProvider } from '@molecule/api-sms-capture'
const fixtures = JSON.parse(await readStdin(process.stdin))
const events = []
const sink = { record: async (event) => events.push(event) }
const names = ['email', 'sms', 'channel', 'push-notifications', 'webhook']
for (const name of names) bond(name, {})
process.env.MOLECULE_ACTIVITY_URL = 'https://example.invalid'
process.env.MOLECULE_ACTIVITY_MODE = 'capture'
await setupActivityCapture()
setSink(sink)
const [email, sms, channel, push, hook] = names.map((n) => get(n))
const results = [
  await email.sendMail(fixtures.email),
  await sms.sendBulk(fixtures.batch),
  await sms.getStatus('id'),
  channel.name,
  await channel.sendMessage('test', { text: 'Hello' }),
  channel.listSupportedFeatures(),
  channel.verifyWebhookSignature({}, 'body'),
  channel.parseInbound('demo'),
  await push.sendMany(fixtures.subs, { title: 'Notice' }, { ttl: 1 }),
  await hook.register('https://example.test', ['order']),
  await hook.dispatch('order', { id: 1 }),
  await hook.list(),
  await hook.getDeliveryLog('a'),
  await hook.retry('delivery'),
]
try {
  push.generateVapidKeys()
} catch (e) {
  results.push(e.message)
}
const real = {
  send: async (to) => {
    if (to === 'bad') throw new Error('Rejected')
    return { to, status: 'sent', id: 'ok' }
  },
}
results.push(await createSMSCaptureProvider(real).sendBulk(fixtures.batch))
try {
  await createEmailCaptureProvider({
    sendMail: async () => {
      throw new Error('vendor detail')
    },
  }).sendMail(fixtures.email)
} catch (e) {
  results.push(e.message)
}
process.stdout.write(JSON.stringify({ events, results }))
