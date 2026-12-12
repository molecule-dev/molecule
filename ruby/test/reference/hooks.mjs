import { setTimeout as delay } from 'node:timers/promises'
import assert from 'node:assert/strict'
const target = 'https://hooks.example.org/orders'
const config = {
  signatureHeader: 'x-auth',
  retryCount: 1,
  maxRetries: 1,
  retryDelay: 5,
  baseDelay: 5,
  maxDelay: 10,
  concurrency: 1,
  timeout: 1234,
}
const options = { headers: { 'x-test': 'contract' }, secret: 'sample' }
const payload = { order: 42, text: 'café' }
const event = 'order.created'
const results = {}
for (const id of ['http', 'queue']) {
  const { createProvider } = await import('@molecule/api-webhook-' + id)
  const p = createProvider(config)
  const hook = await p.register(target, [event], options)
  assert.deepEqual(await p.list(), [hook])
  assert.deepEqual(await p.dispatch('other', payload), [])
  const calls = []
  globalThis.fetch = async (url, init) => {
    assert.equal(init.redirect, 'manual')
    calls.push([String(url), init.method, init.headers, init.body])
    return new Response(null, { status: calls.length === 1 ? 503 : 204 })
  }
  const [receipt] = await p.dispatch(event, payload)
  const logs = async (id, delivery) => {
    for (let i = 0; i < 100; i++) {
      const rows = await p.getDeliveryLog(id)
      if (rows.some((row) => row.id === delivery)) return rows
      await delay(10)
    }
    throw new Error('Missing published delivery')
  }
  const first = await logs(hook.id, receipt.deliveryId)
  await delay(10)
  const retry = await p.retry(receipt.deliveryId)
  const all = await logs(hook.id, retry.deliveryId)
  const page = await p.getDeliveryLog(hook.id, { limit: 1, offset: 1 })
  await p.unregister(hook.id)
  const errors = []
  for (const op of [
    () => p.unregister('unknown'),
    () => p.retry('missing'),
    () => p.retry(receipt.deliveryId),
  ]) {
    try {
      await op()
    } catch (e) {
      errors.push(e.message.replace(hook.id, 'hook'))
    }
  }
  const blocked = await p.register('http://127.0.0.1:1/', [event], { retryCount: 0 })
  const [ack] = await p.dispatch(event, payload)
  const [refusal] = await logs(blocked.id, ack.deliveryId)
  results[id] = { hook, receipt, retry, first, all, page, errors, calls, blocked: refusal.status }
}
console.log(JSON.stringify({ target, config, options, payload, event, results }))
