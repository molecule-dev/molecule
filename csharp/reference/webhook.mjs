import * as http from '@molecule/api-webhook-http'
import * as queue from '@molecule/api-webhook-queue'
import { setTimeout as delay } from 'node:timers/promises'
import assert from 'node:assert/strict'
const rows = []
for (const [queued, api] of [
  [false, http],
  [true, queue],
]) {
  const addresses = [
    '127.0.0.1',
    '10.1.1.1',
    '192.168.1.1',
    '172.31.0.1',
    '172.32.0.1',
    '100.64.0.0',
    '224.1.1.1',
    '169.254.169.254',
    '0.0.0.0',
    '8.8.8.8',
    '192.0.2.1',
    '::1',
    '::',
    '::ffff:127.0.0.1',
    '::ffff:0a00:1',
    'fc00::1',
    'fe80::1',
    '2001:db8::1',
    'invalid',
  ].map((ip) => [ip, api.isPrivateAddress(ip)])
  for (const statuses of [
    [201, 204],
    [400, 503, 200, 401, 204],
    [302, 302, 302, 302, 302, 302],
    [0, 200, 0, 200],
    [202, 200],
  ]) {
    const calls = []
    const config = {
      retryCount: 2,
      maxRetries: 2,
      retryDelay: 5,
      baseDelay: 5,
      maxDelay: 10,
      concurrency: 1,
      signatureHeader: 'x-hmac',
    }
    const client = api.createProvider(config)
    globalThis.fetch = async (url, init) => {
      const status = statuses[calls.length] ?? 200
      calls.push({
        url: url.href,
        method: init.method,
        headers: init.headers,
        body: init.body,
        redirect: init.redirect,
      })
      if (status === 0) throw Error('offline')
      return new Response(null, { status })
    }
    const url = statuses[0] === 202 ? 'http://127.0.0.1/private' : 'https://fixtures.invalid/hook'
    const options = { secret: 'fixture', headers: { 'x-kind': 'event' } }
    const reg = await client.register(url, ['ready', 'update'], options)
    const list = await client.list()
    const empty = await client.dispatch('missing', {})
    const payload = { text: 'hello 日本', items: [1, true, null] }
    const first = await client.dispatch('ready', payload)
    async function wait(id) {
      for (let i = 0; i < 200; i++) {
        const log = await client.getDeliveryLog(reg.id)
        if (log.some((r) => r.id === id)) return log
        await delay(5)
      }
      assert.fail('queued delivery did not finish')
    }
    const before = await wait(first[0].deliveryId)
    await delay(10)
    const retry = await client.retry(first[0].deliveryId)
    const after = await wait(retry.deliveryId)
    const page = await client.getDeliveryLog(reg.id, { offset: 1, limit: 1 })
    await client.unregister(reg.id)
    const errors = []
    for (const op of [
      () => client.retry(first[0].deliveryId),
      () => client.unregister(reg.id),
      () => client.retry('missing'),
    ]) {
      try {
        await op()
        assert.fail()
      } catch (e) {
        errors.push(e.message)
      }
    }
    const last = await client.list()
    rows.push({
      queued,
      statuses,
      addresses,
      url,
      options,
      payload,
      reg,
      list,
      empty,
      first,
      before,
      retry,
      after,
      page,
      errors,
      last,
      calls,
    })
  }
}
console.log(JSON.stringify(rows))
