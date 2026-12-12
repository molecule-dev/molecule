import * as p from '@molecule/api-push-notifications'
const targets = []
for (const pushPlatform of [null, 'FCM', 'apn', 'Web', 'invalid'])
  for (const pushSubscription of [
    null,
    42,
    '',
    '  mobile  ',
    'reject',
    { token: '\u00a0apn ' },
    { registrationId: 'id', token: 'override' },
    { registrationId: '  ', token: 'fallback', registrationType: 'FcM' },
    { registrationId: '', registrationType: 'apn' },
    { registrationType: 'FCM' },
    { endpoint: 'https://example.invalid/', keys: { p256dh: 'a', auth: 'b' } },
    { endpoint: 'x', keys: { auth: 1 } },
    { endpoint: 'x', keys: { auth: '', p256dh: '' }, registrationId: 'device' },
  ]) {
    targets.push({ id: String(targets.length), pushPlatform, pushSubscription })
  }
const payload = { title: 'Hello' },
  options = { ttl: 120 }
async function results() {
  return (await p.sendToDevices(targets, payload, options)).map(
    ({ target, platform, result, error }) => [
      target.id,
      platform,
      p.extractNativeToken(target.pushSubscription) ?? null,
      result ?? error.message,
    ],
  )
}
const missing = await results()
const provider = (platform) => ({
  platform,
  async send(value, payload, options) {
    const token = value.endpoint ?? value
    if (token === 'reject') throw Error('offline')
    return {
      statusCode: 201,
      headers: { platform },
      body: [token, payload.title, options.ttl].join('/'),
    }
  },
})
let configured
const web = {
  ...provider('web'),
  configure(config) {
    configured = config.publicKey
  },
  getPublicKey() {
    return configured
  },
  generateVapidKeys() {
    return { publicKey: 'public', privateKey: 'fixture' }
  },
  async sendMany(subs, payload, opts) {
    return Promise.all(
      subs.map(async (subscription) => ({
        subscription,
        result: await this.send(subscription, payload, opts),
      })),
    )
  },
}
p.setProvider(web)
for (const platform of ['apn', 'fcm']) p.setNativeProvider(platform, provider(platform))
p.configure({ email: 'nobody@example.invalid', ...p.generateVapidKeys() })
const keys = [
  p.hasProvider(),
  p.hasNativeProvider('fcm'),
  p.getPublicKey(),
  await p.fetchPublicKey(),
]
p.setProvider({ ...web, fetchPublicKey: async () => 'remote' })
keys.push(await p.fetchPublicKey())
const batch = (await p.sendMany([targets[10].pushSubscription], payload, options)).map(
  (row) => row.result,
)
console.log(JSON.stringify({ targets, missing, keys, batch, results: await results() }))
