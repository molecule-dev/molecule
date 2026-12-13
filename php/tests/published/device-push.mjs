import { text as readStdin } from 'node:stream/consumers'
import * as core from '@molecule/api-push-notifications'
import {
  buildFcmMessage,
  buildServiceAccountJwt,
  createProvider,
} from '@molecule/api-push-notifications-fcm'
const privateKey = await readStdin(process.stdin)
const web = { endpoint: 'https://example.test', keys: { p256dh: 'x', auth: 'y' } }
const targets = []
for (const pushPlatform of [undefined, 'WEB', 'Fcm', 'APN', 'unknown']) {
  for (const pushSubscription of [
    null,
    '',
    ' id ',
    web,
    { registrationId: ' ABC ' },
    { registrationType: 'FCM', token: ' 123 ' },
    { token: 'device' },
    { registrationType: 'fcm', registrationId: '  ', token: ' backup ' },
    { ...web, registrationType: 'FCM', registrationId: 'token' },
  ]) {
    targets.push({ pushPlatform, pushSubscription })
  }
}
const payload = { title: 'Demo' },
  options = { topic: 'events' }
const format = (rows) =>
  rows.map(({ error, ...rest }) => (error ? { ...rest, error: error.message } : rest))
const before = format(await core.sendToDevices(targets, payload, options))
const driver = (platform) => ({
  send: (destination, payload, options) => ({ platform, destination, payload, options }),
  getPublicKey: () => platform,
})
core.setProvider(driver('web'))
for (const platform of ['apn', 'fcm']) core.setNativeProvider(platform, driver(platform))
const after = format(await core.sendToDevices(targets, payload, options))
const publicKey = await core.fetchPublicKey()
const now = 1735689600
const messages = []
for (const opts of [
  {},
  {
    body: 'hello',
    image: 'img',
    icon: 'notify',
    badge: '12',
    tag: 'x',
    data: { ok: true, n: 42, nested: { a: 1 }, text: 'world' },
  },
  { silent: true, badge: 'abc', data: { token: 'x' } },
  { silent: true, badge: '07' },
]) {
  for (const params of [
    {},
    { urgency: 'normal', ttl: -1 },
    { urgency: 'high', ttl: 12.7, topic: 'demo' },
    { topic: 't', ttl: 0 },
  ]) {
    const p = { title: 'Example', options: opts }
    messages.push({
      payload: p,
      options: params,
      expected: buildFcmMessage('token', p, params, now),
    })
  }
}
const credentials = {
  serviceAccountJson: '',
  projectId: 'project-a',
  clientEmail: 'service@example.test',
  privateKey,
  tokenUri: 'https://example.test/token',
  endpointBaseUrl: 'https://example.test/',
}
const jwt = buildServiceAccountJwt(credentials, now)
const calls = []
const responses = [
  [200, { access_token: 'token-a', expires_in: 3600 }],
  [200, { name: 'first' }],
  [400, { error: { message: 'gone', details: [{ errorCode: 'UNREGISTERED' }] } }],
  [401, { error: { status: 'UNAUTHENTICATED', message: 'expired' } }],
  [200, { access_token: 'token-b' }],
  [200, { name: 'second' }],
  [404, { error: { status: 'NOT_FOUND' } }],
  [429, { error: { message: 'slow down' } }],
]
let index = 0
const push = createProvider({
  ...credentials,
  fetch: async (url, init) => {
    const [status, body] = responses[index++]
    calls.push({
      url,
      method: init.method,
      auth: init.headers.authorization ?? null,
      body: url.endsWith('/token')
        ? new URLSearchParams(init.body).get('grant_type')
        : JSON.parse(init.body),
    })
    return new Response(JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json' },
    })
  },
})
const sends = []
for (const token of ['a', 'b', 'c', 'd', 'e', 'f']) {
  try {
    sends.push(await push.send(token, payload, options))
  } catch (e) {
    sends.push({
      message: e.message,
      statusCode: e.statusCode,
      body: e.body,
      fcmErrorCode: e.fcmErrorCode ?? null,
    })
  }
}
console.log(
  JSON.stringify({
    targets,
    before,
    after,
    publicKey,
    payload,
    options,
    messages,
    now,
    jwt,
    calls,
    responses,
    sends,
  }),
)
