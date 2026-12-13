import { createProvider as direct } from '@molecule/api-webhook-http'
import { createProvider as queued } from '@molecule/api-webhook-queue'
import { setLogger } from '@molecule/api-logger'
import { setTimeout as delay } from 'node:timers/promises'
setLogger({ warn() {}, info() {}, debug() {}, error() {} })
const rows = []
for (const queue of [false, true])
  for (let i = 0; i < 24; i++) {
    const signatureHeader = i % 2 ? 'x-signature' : 'x-webhook-signature'
    const service = (queue ? queued : direct)({
      signatureHeader,
      baseDelay: 1,
      maxDelay: 2,
      retryDelay: 2,
      concurrency: 1,
    })
    const url = [
      'https://example.test/ok',
      'https://example.test/sometimes',
      'https://example.test/failure',
      'https://example.test/redirect',
      'http://127.0.0.1/',
      'http://[::1]/',
    ][i % 6]
    const calls = [],
      keys = new Set()
    globalThis.fetch = async (target, { method, headers, body, redirect }) => {
      const key = headers['x-webhook-delivery-id']
      if (key) keys.add(key)
      const status =
        target.pathname === '/ok'
          ? 204
          : target.pathname === '/sometimes' && calls.length >= 2
            ? 201
            : target.pathname === '/redirect'
              ? 302
              : 503
      if (method !== 'POST' || redirect !== 'manual') throw Error('unsafe redirect or method')
      calls.push({
        headers: { ...headers, ...(key ? { 'x-webhook-delivery-id': 'id' } : {}) },
        body,
      })
      return new Response(null, { status })
    }
    const options = {
      secret: 'test-α',
      headers: { 'x-meta': String(i) },
      retryCount: Math.floor(i / 6),
    }
    const payload = { n: i, value: 'München 🍒', data: [false, null] }
    const r = await service.register(url, ['save', 'delete'], options)
    const ignored = await service.dispatch('other', payload)
    const [result] = await service.dispatch('save', payload)
    async function wait(id) {
      for (let count = 0; count < 200; count++) {
        const log = await service.getDeliveryLog(r.id)
        if (log.some((d) => d.id === id)) return log
        await delay(5)
      }
      throw Error('missing delivery')
    }
    await wait(result.deliveryId)
    await delay(5)
    const retry = await service.retry(result.deliveryId)
    const log = await wait(retry.deliveryId)
    const page = await service.getDeliveryLog(r.id, { offset: 1, limit: 2 })
    await service.unregister(r.id)
    const errors = []
    for (const fn of [
      () => service.retry('none'),
      () => service.unregister('none'),
      () => service.retry(result.deliveryId),
    ]) {
      try {
        await fn()
      } catch (err) {
        errors.push(err.message.replace(r.id, 'hook'))
      }
    }
    rows.push({
      queue,
      url,
      signatureHeader,
      options,
      payload,
      calls,
      keys: keys.size,
      ignored,
      result: result.status,
      retry: retry.status,
      statuses: log.map((d) => d.status),
      page: page.map((d) => d.status),
      errors,
    })
  }
console.log(JSON.stringify(rows))
