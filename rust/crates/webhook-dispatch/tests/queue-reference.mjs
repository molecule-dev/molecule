import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'
import { setTimeout } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'

const { createProvider } = await import(pathToFileURL(process.argv[2]).href)
const event = 'rust-webhook-event'
const signingFixture = 'rust-hook-test-signing'
const url = 'https://rust-webhook-receiver.invalid/rust-delayed'
const options = {
  secret: signingFixture,
  retryCount: 1,
  headers: { 'x-rust-fixture': 'rust-scope' },
}

async function final(provider, webhookId, deliveryId) {
  for (let attempt = 0; attempt < 400; attempt++) {
    const found = (await provider.getDeliveryLog(webhookId)).find(
      (record) => record.id === deliveryId,
    )
    if (found) return found
    await setTimeout(5)
  }
  assert.fail('Published queued delivery did not finish')
}

const originalFetch = globalThis.fetch
try {
  for (const concurrency of [1, 2]) {
    const firstStarted = Promise.withResolvers()
    const firstResponse = Promise.withResolvers()
    const deliveries = []
    let failedAt
    const provider = createProvider({ concurrency, baseDelay: 200, maxDelay: 200 })
    const webhook = await provider.register(url, [event], options)
    globalThis.fetch = async (input, init) => {
      assert.equal(String(input), url)
      assert.equal(init.method, 'POST')
      assert.equal(init.redirect, 'manual')
      const headers = new Headers(init.headers)
      assert.equal(headers.get('x-webhook-event'), event)
      assert.equal(headers.get('x-rust-fixture'), 'rust-scope')
      const signature = createHmac('sha256', signingFixture).update(init.body).digest('hex')
      assert.equal(headers.get('x-webhook-signature'), signature)
      const { kind } = JSON.parse(init.body)
      deliveries.push(kind)
      if (deliveries.length === 1) {
        firstStarted.resolve()
        await firstResponse.promise
        failedAt = Date.now()
        if (concurrency === 1) return new Response(null, { status: 503 })
      }
      if (concurrency === 1 && deliveries.length === 2) {
        assert.equal(kind, 'rust-earlier')
        assert.ok(Date.now() - failedAt >= 190)
      }
      return new Response(null, { status: 204 })
    }

    const [earlier] = await provider.dispatch(event, { kind: 'rust-earlier' })
    const acceptedAt = Date.now()
    assert.deepEqual(earlier, {
      webhookId: webhook.id,
      deliveryId: earlier.deliveryId,
      duration: 0,
      status: 202,
      success: true,
    })
    await firstStarted.promise
    assert.deepEqual(await provider.getDeliveryLog(webhook.id), [])
    await setTimeout(5)
    const [later] = await provider.dispatch(event, { kind: 'rust-later' })
    if (concurrency === 2) {
      assert.equal((await final(provider, webhook.id, later.deliveryId)).status, 204)
    }
    firstResponse.resolve()
    const delivered = await final(provider, webhook.id, earlier.deliveryId)
    assert.equal(delivered.status, 204)
    assert.ok(delivered.success)
    assert.ok(delivered.createdAt.getTime() <= acceptedAt)
    assert.equal((await final(provider, webhook.id, later.deliveryId)).status, 204)
    const expected = ['rust-earlier', 'rust-later']
    if (concurrency === 1) expected.splice(1, 0, 'rust-earlier')
    assert.deepEqual(deliveries, expected)
    const page = await provider.getDeliveryLog(webhook.id, { limit: 1, offset: 1 })
    assert.deepEqual(
      page.map((record) => record.id),
      [earlier.deliveryId],
    )
    await provider.unregister(webhook.id)
    assert.deepEqual(await provider.list(), [])
  }
} finally {
  globalThis.fetch = originalFetch
}

console.log('Published queue matches worker occupancy, final outcomes, and enqueue-time history')
