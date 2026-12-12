import { setSink } from '@molecule/api-activity'
import * as p from '@molecule/api-push-notifications'
import { provider as push } from '@molecule/api-push-capture'
import { provider as channel } from '@molecule/api-channel-capture'
import { provider as webhook } from '@molecule/api-webhook-capture'
import { provider as sms, createSMSCaptureProvider } from '@molecule/api-sms-capture'
const events = []
setSink({ record: async (event) => events.push(event) })
const sub = { endpoint: 'https://test.example', keys: { auth: 'a', p256dh: 'b' } }
const payload = { title: 'News', body: 'Hello' }
const options = { ttl: 10 }
const messages = ['one', 'two', 'three'].map((to) => ({
  to,
  message: 'hello',
  options: { unicode: true },
}))
const results = []
results.push(
  await sms.send('single', 'hello'),
  await sms.sendBulk(messages),
  await sms.getStatus('test'),
)
const tee = createSMSCaptureProvider({
  send: async (to) => {
    if (to === 'two') throw new Error('Rejected')
    return { id: to, status: to === 'one' ? 'sent' : 'failed', to }
  },
})
results.push(await tee.sendBulk(messages))
results.push(
  await webhook.register('https://test.example', ['task']),
  await webhook.dispatch('task', payload),
  await webhook.list(),
  await webhook.getDeliveryLog('a'),
  await webhook.retry('b'),
)
await webhook.unregister('a')
results.push(
  channel.name,
  channel.listSupportedFeatures(),
  channel.verifyWebhookSignature({}, ''),
  channel.parseInbound(payload),
  await channel.sendMessage({ id: 'c' }, { text: 'hello' }),
)
delete process.env.VAPID_PUBLIC_KEY
results.push(p.hasProvider())
try {
  p.requireProvider()
} catch (e) {
  results.push(e.message)
}
p.setProvider(push)
p.configure()
results.push(
  p.hasProvider(),
  p.getPublicKey(),
  await p.fetchPublicKey(),
  await p.send(sub, payload, options),
  await p.sendMany([sub, sub], payload),
)
try {
  p.generateVapidKeys()
} catch (e) {
  results.push(e.message)
}
const targets = []
for (const pushSubscription of [
  null,
  sub,
  ' t ',
  { token: ' hello ' },
  { registrationId: 'a' },
  { registrationId: '  ', token: 't', registrationType: 'fcm' },
  { registrationType: 'FCM' },
  {},
]) {
  for (const pushPlatform of [undefined, 'FCM', 'apn', 'other', 'web'])
    targets.push({ pushSubscription, pushPlatform })
}
p.setNativeProvider('fcm', {
  send: async (token, payload, options) => ({ token, payload, options }),
})
const device = (await p.sendToDevices(targets, payload, options)).map(
  ({ platform, result, error }) => ({ platform, result, error: error?.message }),
)
process.stdout.write(
  JSON.stringify({ sub, payload, options, messages, targets, results, events, device }),
)
