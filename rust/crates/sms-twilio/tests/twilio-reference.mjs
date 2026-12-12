import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { text } from 'node:stream/consumers'
import { pathToFileURL } from 'node:url'

const published = pathToFileURL(process.argv[2])
const require = createRequire(published)
const axios = createRequire(require.resolve('twilio'))('axios')
const { setLevel, setLogger } = await import(new URL('../../api-logger/dist/index.js', published))
const warnings = []
setLevel('warn')
setLogger({
  trace() {},
  debug() {},
  info() {},
  warn(message) {
    warnings.push(message)
  },
  error() {},
  fatal() {},
})
const nock = require('nock')
nock.disableNetConnect()
nock.enableNetConnect('127.0.0.1')
for (const name of ['HTTP_PROXY', 'TWILIO_CA_BUNDLE', 'TWILIO_REGION', 'TWILIO_EDGE']) {
  delete process.env[name]
}

const accountSid = 'AC' + '0'.repeat(32)
const authToken = 'rust-sms-fixture'
const path = `/2010-04-01/Accounts/${accountSid}/Messages`
const created = 'SM' + '1'.repeat(32)
const delivered = 'SM' + '2'.repeat(32)
const failed = 'SM' + '3'.repeat(32)
const missing = 'SM' + '4'.repeat(32)
const callback = 'https://example.test/rust-callback'
const scheduledAt = new Date('2026-03-07T23:00:00.456Z')
const dateUpdated = 'Wed, 24 Aug 2016 18:01:14 +0000'
const basic = `Basic ${Buffer.from(`${accountSid}:${authToken}`).toString('base64')}`
const providerStates = Object.entries({
  queued: 'queued',
  accepted: 'queued',
  scheduled: 'queued',
  sending: 'sent',
  sent: 'sent',
  delivered: 'delivered',
  read: 'delivered',
  failed: 'failed',
  undelivered: 'failed',
  canceled: 'failed',
  'rust-unknown-state': 'queued',
}).map(([upstream, expected], index) => ({
  upstream,
  expected,
  id: 'SM' + (index + 16).toString(16).padStart(32, '0'),
}))
const cases = [
  {
    method: 'POST',
    path: `${path}.json`,
    form: {
      To: 'rust-destination',
      From: 'rust-override',
      Body: 'rust + test',
      SendAt: '2026-03-07T23:00:00Z',
      ScheduleType: 'fixed',
      StatusCallback: callback,
    },
    status: 201,
    body: { sid: created, status: 'scheduled', to: 'rust-destination' },
  },
  {
    method: 'POST',
    path: `${path}.json`,
    form: { To: 'rust-refused', From: 'rust-from', Body: 'rust refused fixture' },
    status: 400,
    body: { code: 21614, message: 'rust synthetic refusal' },
  },
  {
    method: 'POST',
    path: `${path}.json`,
    form: { To: 'rust-first', From: 'rust-from', Body: 'rust works' },
    status: 201,
    body: { sid: created, status: 'scheduled', to: 'rust-first' },
  },
  {
    method: 'POST',
    path: `${path}.json`,
    form: { To: 'rust-second', From: 'rust-from', Body: 'rust canceled fixture' },
    status: 201,
    body: { sid: created, status: 'canceled', to: 'rust-second' },
  },
  {
    method: 'GET',
    path: `${path}/${delivered}.json`,
    status: 200,
    body: { sid: delivered, status: 'read', date_updated: dateUpdated },
  },
  {
    method: 'GET',
    path: `${path}/${failed}.json`,
    status: 200,
    body: {
      sid: failed,
      status: 'undelivered',
      date_updated: dateUpdated,
      error_message: 'rust failure',
    },
  },
  {
    method: 'GET',
    path: `${path}/${missing}.json`,
    status: 404,
    body: { code: 20404, message: 'synthetic missing message' },
  },
  ...providerStates.map(({ id, upstream }) => ({
    method: 'GET',
    path: `${path}/${id}.json`,
    status: 200,
    body: { sid: id, status: upstream, date_updated: dateUpdated },
  })),
]
let badRequest = false
const server = createServer(async (request, response) => {
  try {
    const expected = cases.shift()
    assert.equal(request.method, expected.method)
    assert.equal(request.url, expected.path)
    assert.equal(request.headers.authorization, basic)
    const data = await text(request)
    if (expected.form) {
      assert.equal(request.headers['content-type'], 'application/x-www-form-urlencoded')
      assert.deepEqual(Object.fromEntries(new URLSearchParams(data)), expected.form)
    } else {
      assert.equal(data, '')
    }
    response.writeHead(expected.status, { 'content-type': 'application/json' })
    response.end(JSON.stringify(expected.body))
  } catch {
    badRequest = true
    response.writeHead(500, { 'content-type': 'application/json' }).end('{}')
  }
})
server.listen(0, '127.0.0.1')
const adapter = axios.defaults.adapter

try {
  await once(server, 'listening')
  const host = `http://127.0.0.1:${server.address().port}`
  axios.defaults.adapter = async (request) => {
    const target = new URL(request.url)
    assert.equal(target.origin, 'https://api.twilio.com')
    const result = await fetch(`${host}${target.pathname}${target.search}`, {
      method: request.method,
      headers: request.headers.toJSON(),
      body: request.data,
      signal: AbortSignal.timeout(3000),
    })
    return {
      status: result.status,
      data: await result.json(),
      headers: Object.fromEntries(result.headers),
    }
  }
  const { createProvider, smsTwilioSecretDefinitions } = await import(published)
  assert.equal(smsTwilioSecretDefinitions.length, 3)
  assert.ok(
    smsTwilioSecretDefinitions.every((definition) => definition.required && definition.helpUrl),
  )
  const provider = createProvider({ accountSid, authToken, defaultFrom: 'rust-from' })
  assert.deepEqual(
    await provider.send('rust-destination', 'rust + test', {
      from: 'rust-override',
      scheduledAt,
      callbackUrl: callback,
    }),
    { id: created, status: 'queued', to: 'rust-destination' },
  )
  assert.deepEqual(
    await provider.sendBulk([
      { to: 'rust-refused', message: 'rust refused fixture' },
      { to: 'rust-first', message: 'rust works', options: { callbackUrl: '' } },
      { to: 'rust-second', message: 'rust canceled fixture' },
    ]),
    {
      results: [
        { id: '', status: 'failed', to: 'rust-refused' },
        { id: created, status: 'queued', to: 'rust-first' },
        { id: created, status: 'failed', to: 'rust-second' },
      ],
      total: 3,
      successful: 1,
      failed: 2,
    },
  )
  assert.deepEqual(await provider.getStatus(delivered), {
    id: delivered,
    status: 'delivered',
    deliveredAt: new Date('2016-08-24T18:01:14.000Z'),
  })
  assert.deepEqual(await provider.getStatus(failed), {
    id: failed,
    status: 'failed',
    error: 'rust failure',
  })
  await assert.rejects(provider.getStatus(missing), (error) => error.status === 404)
  for (const { id, expected } of providerStates) {
    const status = await provider.getStatus(id)
    assert.deepEqual(status, {
      id,
      status: expected,
      ...(expected === 'delivered' ? { deliveredAt: new Date('2016-08-24T18:01:14.000Z') } : {}),
    })
  }
  const unconfigured = createProvider({ accountSid: '', authToken: '', defaultFrom: '' })
  await assert.rejects(unconfigured.getStatus(missing), /Twilio accountSid is required/)
  assert.equal(cases.length, 0)
  assert.equal(badRequest, false)
  assert.deepEqual(warnings, ['Twilio SMS send failed for recipient'])
  process.stdout.write('Published Twilio transport and outcomes passed\n')
} catch {
  process.stderr.write('Published Twilio verification failed\n')
  process.exitCode = 1
} finally {
  axios.defaults.adapter = adapter
  server.closeAllConnections()
  await new Promise((resolve) => server.close(resolve))
}
