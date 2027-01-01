/**
 * Regression test: `@molecule/api-payments-stripe` documents and supports
 * conditional atomic order claiming (`checkoutAttempt`), claim release on mint
 * failure or expiry, raw-body webhook signature verification, and `event.id`
 * deduplication.
 *
 * @module
 */

import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

let mockCheckoutCreate: ReturnType<typeof vi.fn>
let mockConstructEvent: ReturnType<typeof vi.fn>

vi.mock('stripe', () => {
  mockCheckoutCreate = vi.fn()
  mockConstructEvent = vi.fn()
  const MockStripe = vi.fn(function () {
    return {
      checkout: { sessions: { create: mockCheckoutCreate } },
      webhooks: { constructEvent: mockConstructEvent },
    }
  })
  return { default: MockStripe }
})

const PACKAGE = join(__dirname, '../..')
const read = (file: string): string => readFileSync(join(PACKAGE, file), 'utf8')
const moduleDoc = (source: string): string =>
  source.slice(source.indexOf('/**'), source.indexOf('*/'))

interface OrderRow {
  id: string
  userId: string
  status: 'unpaid' | 'paid'
  checkoutAttempt: string | null
}

describe('@molecule/api-payments-stripe checkout claim and webhook behavior', () => {
  beforeEach(() => {
    vi.resetModules()
    vi.stubEnv('STRIPE_SECRET_KEY', 'sk_test_claim')
    vi.stubEnv('STRIPE_WEBHOOK_SECRET', 'whsec_test_claim')
  })

  afterEach(() => {
    vi.unstubAllEnvs()
    vi.clearAllMocks()
  })

  it('documents conditional order claim, claim release on failure/expiry, and webhook verification', () => {
    const doc = moduleDoc(read('src/index.ts'))
    expect(doc).toContain('### Behavioral Guarantees')
    expect(doc).toContain('checkout_attempt')
    expect(doc).toContain('checkoutAttempt')
    expect(doc).toContain('checkout.session.expired')
    expect(doc).toContain('verifyWebhookSignature')
    expect(doc).toContain('event.id')
    expect(doc).not.toContain('\u2014')
  })

  it('propagates checkout claim and webhook guarantees into the generated README.md', () => {
    const readme = read('README.md')
    expect(readme).toContain('### Behavioral Guarantees')
    expect(readme).toContain('checkout_attempt')
    expect(readme).toContain('checkoutAttempt')
    expect(readme).toContain('checkout.session.expired')
  })

  it('enforces conditional atomic claim contention, matching claim release on mint failure/expiry, raw-body verification, and event.id dedup', async () => {
    const { createCheckoutSession, verifyWebhookSignature } = await import('../provider.js')

    const orders = new Map<string, OrderRow>([
      ['ord-1', { id: 'ord-1', userId: 'user-1', status: 'unpaid', checkoutAttempt: null }],
      ['ord-paid', { id: 'ord-paid', userId: 'user-1', status: 'paid', checkoutAttempt: null }],
    ])
    const processedEvents = new Set<string>()
    let nonceCounter = 0

    // Atomic conditional update: WHERE id = orderId AND checkout_attempt IS NULL AND status != 'paid'
    const claimOrder = (orderId: string, userId: string): { status: number; nonce?: string } => {
      const row = orders.get(orderId)
      if (!row) return { status: 404 }
      if (row.userId !== userId) return { status: 403 }
      if (row.status === 'paid' || row.checkoutAttempt !== null) return { status: 409 }
      nonceCounter += 1
      const nonce = `attempt-${nonceCounter}`
      row.checkoutAttempt = nonce
      return { status: 200, nonce }
    }

    // Atomic conditional release: WHERE id = orderId AND checkout_attempt = nonce
    const releaseClaim = (orderId: string, nonce: string): boolean => {
      const row = orders.get(orderId)
      if (!row || row.checkoutAttempt !== nonce) return false
      row.checkoutAttempt = null
      return true
    }

    const startCheckout = async (orderId: string, userId: string) => {
      const claim = claimOrder(orderId, userId)
      if (claim.status !== 200 || !claim.nonce) {
        return { status: claim.status }
      }
      try {
        const session = await createCheckoutSession({
          priceId: 'price_server_owned',
          successUrl: 'https://app.example.com/plan-updated?sessionId={CHECKOUT_SESSION_ID}',
          cancelUrl: 'https://app.example.com/checkout',
          clientReferenceId: userId,
          metadata: { orderId, checkoutAttempt: claim.nonce },
        })
        return { status: 200, session, nonce: claim.nonce }
      } catch (_error) {
        releaseClaim(orderId, claim.nonce)
        return { status: 502 }
      }
    }

    // 1. Ownership and already-paid checks block before invoking Stripe.
    expect((await startCheckout('ord-1', 'user-2')).status).toBe(403)
    expect((await startCheckout('ord-paid', 'user-1')).status).toBe(409)
    expect(mockCheckoutCreate).not.toHaveBeenCalled()

    // 2. Mint failure releases the matching claim so retry succeeds.
    mockCheckoutCreate.mockRejectedValueOnce(new Error('Stripe 503'))
    expect((await startCheckout('ord-1', 'user-1')).status).toBe(502)
    expect(orders.get('ord-1')!.checkoutAttempt).toBeNull()

    // 3. Concurrent checkout contention: strictly ONE request claims and mints; second gets 409.
    mockCheckoutCreate.mockImplementation(
      async (params: { metadata?: Record<string, string> }) => ({
        id: `cs_${params.metadata?.checkoutAttempt}`,
        url: 'https://checkout.stripe.com/pay/cs_active',
      }),
    )
    const [resA, resB] = await Promise.all([
      startCheckout('ord-1', 'user-1'),
      startCheckout('ord-1', 'user-1'),
    ])
    expect([resA.status, resB.status].sort()).toEqual([200, 409])
    expect(mockCheckoutCreate).toHaveBeenCalledTimes(2) // 1 failed + 1 succeeded
    const activeNonce = orders.get('ord-1')!.checkoutAttempt!
    expect(activeNonce).toBe('attempt-2')
    expect(mockCheckoutCreate).toHaveBeenLastCalledWith(
      expect.objectContaining({
        client_reference_id: 'user-1',
        metadata: { orderId: 'ord-1', checkoutAttempt: activeNonce },
      }),
      undefined,
    )

    // 4. Raw-body webhook signature verification rejects forged payloads before any state change.
    mockConstructEvent.mockImplementation((rawBody: string | Buffer, sig: string) => {
      if (sig !== 'valid_sig') throw new Error('Invalid signature')
      return JSON.parse(String(rawBody))
    })
    const handleWebhook = (
      rawBody: string,
      sig: string,
    ): { status: number; fulfilled?: boolean } => {
      const event = verifyWebhookSignature(rawBody, sig)
      if (processedEvents.has(event.id)) {
        return { status: 200, fulfilled: false }
      }
      const meta = (event.data.object.metadata ?? {}) as {
        orderId?: string
        checkoutAttempt?: string
      }
      if (event.type === 'checkout.session.expired') {
        if (meta.orderId && meta.checkoutAttempt) {
          releaseClaim(meta.orderId, meta.checkoutAttempt)
        }
        processedEvents.add(event.id)
        return { status: 200 }
      }
      if (event.type === 'checkout.session.completed') {
        const row = meta.orderId ? orders.get(meta.orderId) : undefined
        if (!row) {
          // Missing order row returns non-2xx without recording event.id so Stripe retries.
          return { status: 500 }
        }
        row.status = 'paid'
        row.checkoutAttempt = null
        processedEvents.add(event.id)
        return { status: 200, fulfilled: true }
      }
      processedEvents.add(event.id)
      return { status: 200 }
    }

    expect(() =>
      handleWebhook(
        JSON.stringify({ id: 'evt_bad', type: 'checkout.session.expired', data: { object: {} } }),
        'bad_sig',
      ),
    ).toThrow('Invalid signature')
    expect(orders.get('ord-1')!.checkoutAttempt).toBe(activeNonce)

    // 5. Expired event with stale nonce does NOT release active claim; matching nonce DOES release it.
    handleWebhook(
      JSON.stringify({
        id: 'evt_exp_stale',
        type: 'checkout.session.expired',
        data: { object: { metadata: { orderId: 'ord-1', checkoutAttempt: 'attempt-stale' } } },
      }),
      'valid_sig',
    )
    expect(orders.get('ord-1')!.checkoutAttempt).toBe(activeNonce)

    handleWebhook(
      JSON.stringify({
        id: 'evt_exp_match',
        type: 'checkout.session.expired',
        data: { object: { metadata: { orderId: 'ord-1', checkoutAttempt: activeNonce } } },
      }),
      'valid_sig',
    )
    expect(orders.get('ord-1')!.checkoutAttempt).toBeNull()

    // 6. Missing-order completion returns 500 for retry; valid completion fulfills once and dedupes by event.id.
    const missingRes = handleWebhook(
      JSON.stringify({
        id: 'evt_missing',
        type: 'checkout.session.completed',
        data: { object: { metadata: { orderId: 'ord-unknown' } } },
      }),
      'valid_sig',
    )
    expect(missingRes.status).toBe(500)
    expect(processedEvents.has('evt_missing')).toBe(false)

    const completedPayload = JSON.stringify({
      id: 'evt_paid_1',
      type: 'checkout.session.completed',
      data: { object: { metadata: { orderId: 'ord-1' } } },
    })
    expect(handleWebhook(completedPayload, 'valid_sig')).toEqual({ status: 200, fulfilled: true })
    expect(orders.get('ord-1')!.status).toBe('paid')
    // Duplicate delivery is idempotently deduplicated by event.id.
    expect(handleWebhook(completedPayload, 'valid_sig')).toEqual({ status: 200, fulfilled: false })
  })
})
