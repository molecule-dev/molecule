import * as p from '@molecule/api-push-notifications'
import { createPushCaptureProvider } from '@molecule/api-push-capture'
import { setSink } from '@molecule/api-activity'
process.env.VAPID_PUBLIC_KEY = 'local'
const s = { endpoint: 'one', keys: { auth: 'a', p256dh: 'key' } }
const targets = [
  s,
  null,
  ' ',
  { registrationId: ' apn ' },
  { registrationType: 'fcm', registrationId: ' f ' },
  { registrationType: 'fcm', token: ' t ' },
  { token: 'x' },
  {},
].flatMap((pushSubscription) =>
  [undefined, 'FCM', 'apn', 'web', 'unknown'].map((pushPlatform) => ({
    pushSubscription,
    pushPlatform,
  })),
)
const payload = { title: 'Hello' },
  options = { TTL: 20 }
async function error(cb) {
  try {
    return await cb()
  } catch (e) {
    return e.message
  }
}
const out = {
  targets,
  missing: [
    p.hasProvider(),
    p.hasNativeProvider('fcm'),
    await error(p.requireProvider),
    await error(() => p.requireNativeProvider('apn')),
  ],
}
const real = {
  send: async (s, p, o) => {
    if (s.endpoint === 'bad') throw Error('offline')
    return { s, p, o }
  },
  getPublicKey: () => 'sync',
  generateVapidKeys: () => ({ publicKey: 'pub', privateKey: 'fixture' }),
  configure(c) {
    this.config = c
  },
}
for (const name of ['apn', 'fcm']) p.setNativeProvider(name, real)
out.native = [p.hasProvider(), p.hasNativeProvider('fcm')]
p.setProvider(real)
out.devices = await p.sendToDevices(targets, payload, options)
out.fallback = await p.fetchPublicKey()
out.capture = []
for (const provider of [undefined, { ...real, fetchPublicKey: async () => 'async' }]) {
  const events = []
  setSink({ record: ({ id, timestamp, ...rest }) => events.push(rest) })
  p.setProvider(createPushCaptureProvider(provider))
  p.configure({ subject: 'test' })
  out.capture.push([
    provider?.config ?? null,
    p.getPublicKey(),
    await p.fetchPublicKey(),
    await error(p.generateVapidKeys),
    await p.sendMany([s, { ...s, endpoint: 'bad' }], payload, options),
    await p.send(s, payload),
    events,
  ])
}
console.log(JSON.stringify(out, (_, v) => (v instanceof Error ? v.message : v)))
