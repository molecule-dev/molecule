import { setSink, getSink } from '@molecule/api-activity'
import { bond, get } from '@molecule/api-bond'
import { setupActivityCapture } from '@molecule/api-activity-capture'
import { createEmailCaptureProvider as email } from '@molecule/api-emails-capture'
import { createPushCaptureProvider as push } from '@molecule/api-push-capture'
import { createSMSCaptureProvider as sms } from '@molecule/api-sms-capture'
import { createChannelCaptureProvider as channel } from '@molecule/api-channel-capture'
import { createWebhookCaptureProvider as webhook } from '@molecule/api-webhook-capture'
const result = {}
const cases = {
  email: [
    email,
    'sendMail',
    [
      {
        from: 'a@example.test',
        to: [{ address: 'b@example.test' }, 'c@example.test'],
        subject: 'News',
        text: 'Hi',
      },
    ],
  ],
  sms: [sms, 'send', ['+15550100', 'hello', { tag: 'sample' }]],
  push: [push, 'send', [{ endpoint: 'https://example.test' }, { title: 'Title' }, { ttl: 1 }]],
  webhook: [webhook, 'dispatch', ['renewed', { id: 'a' }]],
  channel: [channel, 'sendMessage', ['abc', { text: 'msg' }]],
}
for (const [key, [create, op, args]] of Object.entries(cases)) {
  const events = []
  setSink({ record: (event) => events.push(event) })
  const outcomes = []
  for (const real of [
    undefined,
    { [op]: async () => ({ ok: true }) },
    {
      [op]: async () => {
        throw new Error('test failure')
      },
    },
  ]) {
    try {
      outcomes.push(await create(real)[op](...args))
    } catch (e) {
      outcomes.push(e.message)
    }
  }
  result[key] = { events, outcomes }
}
setSink({ record: () => {} })
const w = webhook()
result.webhookExtra = [
  await w.register('url', ['e'], { secret: 'sample' }),
  await w.retry('retry'),
  await w.getDeliveryLog('a'),
  await w.list(),
]
const c = channel()
result.channelExtra = [
  c.name,
  c.parseInbound({ a: 1 }),
  c.verifyWebhookSignature({}, 'body'),
  c.listSupportedFeatures(),
]
const s = sms({
  send: async (to) => {
    if (to === 'bad') throw new Error('bad')
    return { to, status: to === 'fail' ? 'failed' : 'sent' }
  },
})
result.smsExtra = [
  await sms().getStatus('abc'),
  await s.sendBulk(['ok', 'bad', 'fail'].map((to) => ({ to, message: 'msg' }))),
]
process.env.VAPID_PUBLIC_KEY = 'sample'
const p = push()
let keyError
try {
  p.generateVapidKeys()
} catch (e) {
  keyError = e.message
}
result.pushExtra = [
  keyError,
  p.getPublicKey(),
  await p.fetchPublicKey(),
  await p.sendMany([{ endpoint: 'a' }, { endpoint: 'b' }], { title: 't' }),
]
result.setup = []
for (const mode of ['off', 'tee', 'capture']) {
  const real = { send: async () => ({ ok: true }) }
  bond('sms', real)
  process.env.MOLECULE_ACTIVITY_URL = mode === 'off' ? '' : 'http://127.0.0.1:1'
  process.env.MOLECULE_ACTIVITY_MODE = mode
  await setupActivityCapture()
  const configured = !!getSink()
  setSink({ record: () => {} })
  result.setup.push([
    get('sms') === real,
    configured,
    !!get('channel'),
    await get('sms').send('n', 'msg'),
  ])
}
console.log(JSON.stringify(result))
