import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'

const module = pathToFileURL(process.argv[2])
const nock = createRequire(module)('nock')
nock.disableNetConnect()

try {
  const { createProvider, smsVonageSecretDefinitions } = await import(module)
  assert.equal(smsVonageSecretDefinitions.length, 3)
  assert.ok(
    smsVonageSecretDefinitions.every((definition) => definition.required && definition.helpUrl),
  )
  const provider = createProvider({
    apiKey: 'fixture-api-key',
    apiSecret: 'fixture-api-secret',
    defaultFrom: 'RustSender',
  })
  const first = '+12025550101'
  const rejected = '+12025550102'
  const third = '+12025550103'
  const emptyId = '+12025550104'
  const splitFailure = '+12025550105'
  const callback = 'https://example.test/rust-callback'
  const wireId = 'rust-vonage-wire-id'
  const sdkId = 'rust-vonage-sdk-id'
  const origin = nock('https://rest.nexmo.com', {
    reqheaders: {
      authorization: `Basic ${Buffer.from('fixture-api-key:fixture-api-secret').toString('base64')}`,
      'content-type': 'application/json',
    },
  })
  const refusal = {
    'message-count': '1',
    messages: [{ status: '29', 'error-text': 'synthetic refusal' }],
  }
  const wire = { status: '0', 'message-id': wireId, to: '12025550101' }
  const accepted = (message) => ({ 'message-count': '1', messages: [message] })
  origin
    .post('/sms/json', {
      to: first,
      from: 'RustSender',
      text: 'Rust & café',
      callback,
      'status-report-req': true,
    })
    .reply(200, accepted(wire))
    .post('/sms/json', { to: rejected, from: 'RustSender', text: 'Rust rejected' })
    .twice()
    .reply(200, refusal)
    .post('/sms/json', { to: first, from: 'RustSender', text: 'Rust first' })
    .reply(200, accepted(wire))
    .post('/sms/json', { to: third, from: 'RustOverride', text: 'Rust third' })
    .reply(200, accepted({ status: '0', messageId: sdkId }))
    .post('/sms/json', { to: emptyId, from: 'RustSender', text: 'Rust absent ID' })
    .reply(200, accepted({ status: '0' }))
    .post('/sms/json', { to: splitFailure, from: 'RustSender', text: 'Rust split refusal' })
    .reply(200, { 'message-count': '2', messages: [wire, { status: '29' }] })

  const single = { id: wireId, status: 'queued', to: '12025550101' }
  assert.deepEqual(await provider.send(first, 'Rust & café', { callbackUrl: callback }), single)
  await assert.rejects(provider.send(rejected, 'Rust rejected'), /synthetic refusal/)
  const batch = await provider.sendBulk([
    { to: first, message: 'Rust first' },
    { to: rejected, message: 'Rust rejected' },
    { to: third, message: 'Rust third', options: { from: 'RustOverride' } },
  ])
  assert.deepEqual(batch, {
    results: [
      single,
      { id: '', status: 'failed', to: rejected },
      { id: sdkId, status: 'queued', to: third },
    ],
    total: 3,
    successful: 2,
    failed: 1,
  })
  assert.deepEqual(await provider.send(emptyId, 'Rust absent ID'), {
    id: '',
    status: 'queued',
    to: emptyId,
  })
  await assert.rejects(
    provider.send(splitFailure, 'Rust split refusal'),
    /Some SMS messages failed/,
  )
  await assert.rejects(
    provider.send(first, 'Rust scheduled', { scheduledAt: '2030-01-01T00:00:00Z' }),
    /scheduled sending/,
  )
  await assert.rejects(provider.getStatus('rust-status-id'), /does not support message status/)
  const missingKey = createProvider({ apiKey: '', apiSecret: '', defaultFrom: '' })
  await assert.rejects(
    missingKey.send(first, 'Rust missing configuration'),
    /Vonage apiKey is required/,
  )
  assert.ok(origin.isDone())
  process.stdout.write('Published Vonage transport and outcomes passed\n')
} catch {
  process.stderr.write('Published Vonage verification failed\n')
  process.exitCode = 1
} finally {
  nock.cleanAll()
}
