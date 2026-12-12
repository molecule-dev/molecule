import * as p from '@molecule/api-push-notifications'
const targets = [
  {
    pushSubscription: {
      endpoint: 'web',
      keys: { auth: 'a', p256dh: 'p' },
      registrationId: 'ignored',
    },
  },
  { pushSubscription: { registrationType: 'fcm', registrationId: ' id ', token: 't' } },
  { pushSubscription: { registrationId: ' r ' } },
  { pushPlatform: 'FCM', pushSubscription: ' trimmed ' },
  { pushPlatform: 'APN', pushSubscription: { registrationId: ' ', token: ' alt ' } },
  { pushPlatform: 'fcm', pushSubscription: ' ' },
  { pushPlatform: 'apn', pushSubscription: null },
  { pushPlatform: 'web', pushSubscription: { endpoint: 'bad' } },
  { pushPlatform: 'other', pushSubscription: { token: 'default web' } },
  {},
]
const calls = []
const provider = (name) => ({
  send: async (...args) => ({ name, args }),
  sendMany: async (...args) => {
    calls.push(args)
  },
  configure: (config) => calls.push(config),
  getPublicKey: () => name,
  generateVapidKeys: () => ({ publicKey: name }),
})
const run = async () =>
  (await p.sendToDevices(targets, { title: 'T' }, { ttl: 1 })).map((row) => ({
    ...row,
    error: row.error?.message,
  }))
const before = [p.hasProvider(), p.hasNativeProvider('fcm')]
const missing = await run()
p.setProvider(provider('web'))
p.setNativeProvider('fcm', provider('fcm'))
p.setNativeProvider('apn', provider('apn'))
const after = [p.hasProvider(), p.hasNativeProvider('fcm')]
const sent = await run()
p.configure({ a: 1 })
await p.sendMany([targets[0].pushSubscription], { title: 'T' }, { ttl: 1 })
const keys = [p.getPublicKey(), await p.fetchPublicKey(), p.generateVapidKeys()]
p.setProvider({ ...provider('new'), fetchPublicKey: async () => 'remote' })
keys.push(await p.fetchPublicKey())
console.log(JSON.stringify({ targets, before, missing, after, sent, calls, keys }))
