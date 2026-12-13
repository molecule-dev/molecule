import { text as readStdin } from 'node:stream/consumers'
import { createECDH, randomBytes, createPublicKey, verify } from 'node:crypto'
import assert from 'node:assert/strict'
import ece from 'http_ece'
import webPush from 'web-push'
import { createProvider } from '@molecule/api-push-notifications-web-push'
delete process.env.VAPID_EMAIL
delete process.env.VAPID_PUBLIC_KEY
delete process.env.VAPID_PRIVATE_KEY
const receiver = createECDH('prime256v1')
const input = JSON.parse(await readStdin(process.stdin))
const decode = (s) => Buffer.from(s, 'base64url')
function inspect(headers, body, auth) {
  const h = Object.fromEntries(
    Object.entries(headers).map(([k, v]) => [k.toLowerCase(), String(v)]),
  )
  const [token, k] = h.authorization.replace(/^vapid t=/, '').split(/,\s*k=/)
  const [header, claims, sig] = token.split('.')
  const raw = decode(k)
  const key = createPublicKey({
    format: 'jwk',
    key: {
      kty: 'EC',
      crv: 'P-256',
      x: raw.subarray(1, 33).toString('base64url'),
      y: raw.subarray(33).toString('base64url'),
    },
  })
  assert.ok(
    verify(
      'sha256',
      Buffer.from(header + '.' + claims),
      { key, dsaEncoding: 'ieee-p1363' },
      decode(sig),
    ),
  )
  const { aud, sub, exp } = JSON.parse(decode(claims))
  assert.ok(exp > Date.now() / 1000 && exp <= Date.now() / 1000 + 86400)
  const payload = JSON.parse(
    ece.decrypt(body, { version: 'aes128gcm', privateKey: receiver, authSecret: decode(auth) }),
  )
  return {
    payload,
    sub,
    aud,
    key: k,
    encoding: h['content-encoding'],
    ttl: h.ttl,
    urgency: h.urgency,
    topic: h.topic,
  }
}
if (input.packets) {
  receiver.setPrivateKey(decode(input.privateKey))
  console.log(
    JSON.stringify(
      input.packets.map(({ headers, body }) => inspect(headers, decode(body), input.auth)),
    ),
  )
} else {
  const api = createProvider()
  const sub = {
    endpoint: 'https://example.test/send',
    keys: {
      p256dh: receiver.generateKeys().toString('base64url'),
      auth: randomBytes(16).toString('base64url'),
    },
  }
  const payload = { title: 'Hello 🍃', options: { body: 'A message' } }
  const packets = []
  webPush.sendNotification = async (...args) => {
    const details = webPush.generateRequestDetails(...args)
    packets.push(inspect(details.headers, details.body, sub.keys.auth))
    return { statusCode: 201, headers: { 'x-demo': 'ok' }, body: 'sent' }
  }
  const cases = []
  const send = async (options) => {
    try {
      cases.push({ options, result: await api.send(sub, payload, options) })
    } catch (error) {
      cases.push({ options, error: error.message })
    }
  }
  await send()
  const keys = api.generateVapidKeys()
  for (const email of ['test@example.test', 'mailto:test@example.test', 'https://example.test']) {
    api.configure({ ...keys, email })
    await send()
    await send({ ttl: 45, urgency: 'high', topic: 'alpha_1' })
  }
  for (const options of [
    { ttl: -1 },
    { urgency: 'urgent' },
    { topic: '!bad' },
    { topic: 'a'.repeat(33) },
  ])
    await send(options)
  assert.equal(packets.length, 6)
  console.log(
    JSON.stringify({
      privateKey: receiver.getPrivateKey().toString('base64url'),
      keys,
      sub,
      payload,
      cases,
      packets,
    }),
  )
}
