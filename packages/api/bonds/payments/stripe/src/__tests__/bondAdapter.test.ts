/**
 * Tests for the Stripe bond adapter.
 *
 * @module
 */

import crypto from 'crypto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type * as provider from '../provider.js'
import type { CheckoutSessionResult, SubscriptionResult } from '../types.js'

/**
 * Builds the same tagged shape `@molecule/api-secrets`'s `configNotConfiguredError()`
 * produces, without statically importing that package here — a top-level import
 * of `@molecule/api-secrets` would evaluate its module-load-time `getLogger()`
 * call BEFORE `mockLogger` below is initialized (ESM imports run before a
 * module's own top-level statements), throwing a TDZ ReferenceError.
 */
const configNotConfiguredError = (
  key: string,
  capability: string,
): Error & { statusCode: number; errorKey: string } =>
  Object.assign(new Error(`${key} is not set — ${capability} is disabled.`), {
    statusCode: 503,
    errorKey: 'config.notConfigured',
  })

// ─── Mock data ───────────────────────────────────────────────────────────────

// Far-future period end (year 2099) so status/period gating treats the default
// fixture as a live subscription.
const FUTURE_MS = 4070908800000

const mockSubscriptionResult: SubscriptionResult = {
  id: 'sub_abc123',
  status: 'active',
  customer: 'cus_customer1',
  items: {
    data: [{ id: 'si_item1', price: { product: 'prod_premium' } }],
  },
  current_period_start: 1700000000,
  current_period_end: 4070908800,
  cancel_at_period_end: false,
  canceled_at: null,
}

const mockCheckoutSessionResult: CheckoutSessionResult = {
  id: 'cs_test_session',
  url: 'https://checkout.stripe.com/pay/cs_test_session',
  subscription: 'sub_abc123',
}

// ─── Provider mock functions ─────────────────────────────────────────────────

const mockCreateCheckoutSession = vi.fn<typeof provider.createCheckoutSession>()
const mockGetCheckoutSession = vi.fn<typeof provider.getCheckoutSession>()
const mockGetSubscription = vi.fn<typeof provider.getSubscription>()
const mockNormalizeSubscription = vi.fn<typeof provider.normalizeSubscription>()
const mockStripeUpdateSubscription = vi.fn<typeof provider.updateSubscription>()
const mockVerifyWebhookSignature = vi.fn<typeof provider.verifyWebhookSignature>()

vi.mock('../provider.js', () => ({
  createCheckoutSession: (...args: Parameters<typeof provider.createCheckoutSession>) =>
    mockCreateCheckoutSession(...args),
  getCheckoutSession: (...args: Parameters<typeof provider.getCheckoutSession>) =>
    mockGetCheckoutSession(...args),
  getSubscription: (...args: Parameters<typeof provider.getSubscription>) =>
    mockGetSubscription(...args),
  normalizeSubscription: (...args: Parameters<typeof provider.normalizeSubscription>) =>
    mockNormalizeSubscription(...args),
  normalizeSubscriptionStatus: (rawStatus: string | undefined) => {
    const statusMap: Record<string, string> = {
      active: 'active',
      canceled: 'canceled',
      incomplete: 'pending',
      incomplete_expired: 'expired',
      past_due: 'past_due',
      paused: 'paused',
      trialing: 'trialing',
      unpaid: 'past_due',
    }
    return (rawStatus && statusMap[rawStatus]) || 'unknown'
  },
  updateSubscription: (...args: Parameters<typeof provider.updateSubscription>) =>
    mockStripeUpdateSubscription(...args),
  verifyWebhookSignature: (...args: Parameters<typeof provider.verifyWebhookSignature>) =>
    mockVerifyWebhookSignature(...args),
}))

// ─── Bond mock ───────────────────────────────────────────────────────────────

const mockFindByUserId = vi.fn()
const mockPaymentRecordService = {
  findByUserId: mockFindByUserId,
  store: vi.fn(),
  findByTransaction: vi.fn(),
  findByCustomerData: vi.fn(),
  deleteByUserId: vi.fn(),
}

const mockLogger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), trace: vi.fn() }

vi.mock('@molecule/api-bond', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getLogger: () => mockLogger,
  get: vi.fn(() => mockPaymentRecordService),
}))

// ─── Tests ───────────────────────────────────────────────────────────────────

describe('Stripe Bond Adapter', () => {
  beforeEach(() => {
    vi.stubEnv('STRIPE_SECRET_KEY', 'sk_test_123')
    vi.stubEnv('STRIPE_WEBHOOK_SECRET', 'whsec_test_123')
    vi.stubEnv('API_ORIGIN', 'https://api.example.com')
    vi.stubEnv('APP_ORIGIN', 'https://app.example.com')
    // Pinned so the localhost fallback (PORT - 1000) is deterministic and the
    // default return path is never inherited from the developer's shell.
    vi.stubEnv('PORT', '4000')
    vi.stubEnv('PAYMENTS_PLAN_UPDATED_PATH', '')
    vi.stubEnv('PAYMENTS_CHECKOUT_CANCEL_PATH', '')

    // Default mock implementations
    mockGetCheckoutSession.mockResolvedValue(mockCheckoutSessionResult)
    mockGetSubscription.mockResolvedValue(mockSubscriptionResult)
    mockNormalizeSubscription.mockReturnValue({
      provider: 'stripe',
      subscriptionId: 'sub_abc123',
      productId: 'prod_premium',
      status: 'active',
      isActive: true,
      currentPeriodStart: 1700000000000,
      currentPeriodEnd: FUTURE_MS,
      willRenew: true,
      canceledAt: undefined,
      rawData: { customer: 'cus_customer1', ...mockSubscriptionResult },
    })
    mockCreateCheckoutSession.mockResolvedValue({
      id: 'cs_new_session',
      url: 'https://checkout.stripe.com/pay/cs_new_session',
    })
    mockStripeUpdateSubscription.mockResolvedValue(mockSubscriptionResult)
  })

  afterEach(() => {
    vi.unstubAllEnvs()
    vi.clearAllMocks()
  })

  // ─── verifySubscription ──────────────────────────────────────────────────

  describe('verifySubscription', () => {
    it('should resolve a checkout session ID (cs_ prefix) to a subscription', async () => {
      const { paymentProvider } = await import('../bondAdapter.js')

      const result = await paymentProvider.verifySubscription!('cs_test_session')

      expect(mockGetCheckoutSession).toHaveBeenCalledWith('cs_test_session')
      expect(mockGetSubscription).toHaveBeenCalledWith('sub_abc123')
      expect(result).not.toBeNull()
      expect(result!.productId).toBe('prod_premium')
      expect(result!.transactionId).toBe('sub_abc123')
    })

    it('should return null when checkout session has no subscription', async () => {
      mockGetCheckoutSession.mockResolvedValue({
        id: 'cs_no_sub',
        url: 'https://checkout.stripe.com/pay/cs_no_sub',
        subscription: undefined,
      })

      const { paymentProvider } = await import('../bondAdapter.js')

      const result = await paymentProvider.verifySubscription!('cs_no_sub')

      expect(mockGetCheckoutSession).toHaveBeenCalledWith('cs_no_sub')
      expect(mockGetSubscription).not.toHaveBeenCalled()
      expect(result).toBeNull()
    })

    it('should call getSubscription directly for a sub_ prefix ID', async () => {
      const { paymentProvider } = await import('../bondAdapter.js')

      const result = await paymentProvider.verifySubscription!('sub_abc123')

      expect(mockGetCheckoutSession).not.toHaveBeenCalled()
      expect(mockGetSubscription).toHaveBeenCalledWith('sub_abc123')
      expect(result).not.toBeNull()
      expect(result!.productId).toBe('prod_premium')
      expect(result!.transactionId).toBe('sub_abc123')
    })

    it('should return verified subscription with correct fields', async () => {
      const { paymentProvider } = await import('../bondAdapter.js')

      const result = await paymentProvider.verifySubscription!('sub_abc123')

      expect(result).toEqual({
        productId: 'prod_premium',
        transactionId: 'sub_abc123',
        expiresAt: new Date(FUTURE_MS).toISOString(),
        autoRenews: true,
        data: {
          customerId: 'cus_customer1',
          subscriptionId: 'sub_abc123',
          viaCheckoutSession: false,
        },
      })
    })

    it('flags viaCheckoutSession=true and carries sessionUserId when resolving a cs_ checkout session', async () => {
      mockGetCheckoutSession.mockResolvedValueOnce({
        id: 'cs_test_session',
        url: null,
        subscription: 'sub_abc123',
        clientReferenceId: 'user-owner-1',
      })
      const { paymentProvider } = await import('../bondAdapter.js')

      const result = await paymentProvider.verifySubscription!('cs_test_session')

      expect(result!.data).toMatchObject({
        subscriptionId: 'sub_abc123',
        viaCheckoutSession: true,
        sessionUserId: 'user-owner-1',
      })
    })

    it('returns null when the subscription is not active (past_due/canceled)', async () => {
      mockNormalizeSubscription.mockReturnValue({
        provider: 'stripe',
        subscriptionId: 'sub_abc123',
        productId: 'prod_premium',
        status: 'past_due',
        isActive: false,
        currentPeriodEnd: FUTURE_MS,
        willRenew: false,
        rawData: { customer: 'cus_customer1' },
      })

      const { paymentProvider } = await import('../bondAdapter.js')

      const result = await paymentProvider.verifySubscription!('sub_abc123')

      expect(result).toBeNull()
    })

    it('returns null when the current period has already ended', async () => {
      mockNormalizeSubscription.mockReturnValue({
        provider: 'stripe',
        subscriptionId: 'sub_abc123',
        productId: 'prod_premium',
        status: 'active',
        isActive: true,
        currentPeriodEnd: 1000, // long past
        willRenew: true,
        rawData: { customer: 'cus_customer1' },
      })

      const { paymentProvider } = await import('../bondAdapter.js')

      const result = await paymentProvider.verifySubscription!('sub_abc123')

      expect(result).toBeNull()
    })

    it('should return null when getSubscription returns null', async () => {
      mockGetSubscription.mockResolvedValue(null as unknown as SubscriptionResult)

      const { paymentProvider } = await import('../bondAdapter.js')

      const result = await paymentProvider.verifySubscription!('sub_nonexistent')

      expect(result).toBeNull()
    })

    it('should return null and log error when an exception is thrown', async () => {
      mockGetSubscription.mockRejectedValue(new Error('Stripe API failure'))

      const { paymentProvider } = await import('../bondAdapter.js')

      const result = await paymentProvider.verifySubscription!('sub_broken')

      expect(result).toBeNull()
      expect(mockLogger.error).toHaveBeenCalledWith(
        'Stripe bondAdapter verifySubscription error:',
        expect.any(Error),
      )
    })

    it('RETHROWS a config-not-configured error instead of swallowing it to null [ambiguous-failure]', async () => {
      // A missing STRIPE_SECRET_KEY (getClient()) is a DIFFERENT failure than
      // "no active subscription" — it must propagate so the resource handler
      // can surface the actionable 503 instead of a generic 400 that reads
      // identically to a genuinely invalid subscription.
      mockGetSubscription.mockRejectedValue(
        configNotConfiguredError('STRIPE_SECRET_KEY', 'payments'),
      )

      const { paymentProvider } = await import('../bondAdapter.js')

      await expect(paymentProvider.verifySubscription!('sub_abc123')).rejects.toMatchObject({
        statusCode: 503,
        errorKey: 'config.notConfigured',
      })
      // Rethrown, not logged-and-swallowed like a genuine verification failure.
      expect(mockLogger.error).not.toHaveBeenCalled()
    })

    it('should handle expiresAt as undefined when currentPeriodEnd is missing', async () => {
      mockNormalizeSubscription.mockReturnValue({
        provider: 'stripe',
        subscriptionId: 'sub_abc123',
        productId: 'prod_premium',
        status: 'active',
        isActive: true,
        currentPeriodEnd: undefined,
        willRenew: true,
        rawData: { customer: 'cus_customer1' },
      })

      const { paymentProvider } = await import('../bondAdapter.js')

      const result = await paymentProvider.verifySubscription!('sub_abc123')

      expect(result).not.toBeNull()
      expect(result!.expiresAt).toBeUndefined()
    })

    it('should extract customerId from rawData when it is a string', async () => {
      mockNormalizeSubscription.mockReturnValue({
        provider: 'stripe',
        subscriptionId: 'sub_abc123',
        productId: 'prod_premium',
        status: 'active',
        isActive: true,
        currentPeriodEnd: FUTURE_MS,
        willRenew: false,
        rawData: { customer: 'cus_specific_id' },
      })

      const { paymentProvider } = await import('../bondAdapter.js')

      const result = await paymentProvider.verifySubscription!('sub_abc123')

      expect(result!.data).toEqual({
        customerId: 'cus_specific_id',
        subscriptionId: 'sub_abc123',
        viaCheckoutSession: false,
      })
    })

    it('should set customerId to undefined when rawData.customer is not a string', async () => {
      mockNormalizeSubscription.mockReturnValue({
        provider: 'stripe',
        subscriptionId: 'sub_abc123',
        productId: 'prod_premium',
        status: 'active',
        isActive: true,
        currentPeriodEnd: FUTURE_MS,
        willRenew: true,
        rawData: { customer: { id: 'cus_object' } },
      })

      const { paymentProvider } = await import('../bondAdapter.js')

      const result = await paymentProvider.verifySubscription!('sub_abc123')

      expect(result!.data).toEqual({
        customerId: undefined,
        subscriptionId: 'sub_abc123',
        viaCheckoutSession: false,
      })
    })
  })

  // ─── handleWebhookEvent ──────────────────────────────────────────────────

  describe('handleWebhookEvent', () => {
    it('should return null if body is missing', async () => {
      const { paymentProvider } = await import('../bondAdapter.js')

      const result = await paymentProvider.handleWebhookEvent!({
        body: undefined,
        headers: { 'stripe-signature': 'sig_valid' },
      })

      expect(result).toBeNull()
      expect(mockLogger.error).toHaveBeenCalledWith(
        'Stripe bondAdapter handleWebhookEvent: missing body or stripe-signature.',
      )
    })

    it('should return null if stripe-signature header is missing', async () => {
      const { paymentProvider } = await import('../bondAdapter.js')

      const result = await paymentProvider.handleWebhookEvent!({
        body: '{"some":"data"}',
        headers: {},
      })

      expect(result).toBeNull()
    })

    it('should use rawBody if available', async () => {
      const rawBody = '{"raw":"body"}'
      mockVerifyWebhookSignature.mockReturnValue({
        type: 'customer.subscription.created',
        data: {
          object: {
            customer: 'cus_123',
            items: { data: [{ price: { product: 'prod_123' }, current_period_end: 1702592000 }] },
            canceled_at: null,
            cancel_at_period_end: false,
          },
        },
      })

      const { paymentProvider } = await import('../bondAdapter.js')

      await paymentProvider.handleWebhookEvent!({
        body: '{"other":"data"}',
        rawBody,
        headers: { 'stripe-signature': 'sig_valid' },
      })

      expect(mockVerifyWebhookSignature).toHaveBeenCalledWith(rawBody, 'sig_valid')
    })

    it('should map customer.subscription.created to "created"', async () => {
      mockVerifyWebhookSignature.mockReturnValue({
        type: 'customer.subscription.created',
        data: {
          object: {
            customer: 'cus_123',
            items: { data: [{ price: { product: 'prod_123' }, current_period_end: 1702592000 }] },
            canceled_at: null,
            cancel_at_period_end: false,
          },
        },
      })

      const { paymentProvider } = await import('../bondAdapter.js')

      const result = await paymentProvider.handleWebhookEvent!({
        body: '{}',
        headers: { 'stripe-signature': 'sig_valid' },
      })

      expect(result).not.toBeNull()
      expect(result!.type).toBe('created')
    })

    it('should omit expiresAt instead of throwing on out-of-range current_period_end', async () => {
      mockVerifyWebhookSignature.mockReturnValue({
        type: 'customer.subscription.updated',
        data: {
          object: {
            customer: 'cus_123',
            status: 'active',
            items: { data: [{ price: { product: 'prod_123' }, current_period_end: 1e16 }] },
          },
        },
      })

      const { paymentProvider } = await import('../bondAdapter.js')

      const result = await paymentProvider.handleWebhookEvent!({
        body: '{}',
        headers: { 'stripe-signature': 'sig_valid' },
      })

      expect(result).not.toBeNull()
      expect(result!.subscription).toBeDefined()
      expect(result!.subscription!.expiresAt).toBeUndefined()
    })

    it('should surface BOTH the product and price ids from the subscription item', async () => {
      // Apps register plans by PRICE id (env-configured STRIPE_<APP>_* values),
      // while Stripe reports the parent product id — plan resolution needs both.
      mockVerifyWebhookSignature.mockReturnValue({
        type: 'customer.subscription.created',
        data: {
          object: {
            customer: 'cus_123',
            status: 'active',
            items: {
              data: [
                {
                  price: { product: 'prod_123', id: 'price_456' },
                  current_period_end: 1702592000,
                },
              ],
            },
            canceled_at: null,
            cancel_at_period_end: false,
          },
        },
      })

      const { paymentProvider } = await import('../bondAdapter.js')

      const result = await paymentProvider.handleWebhookEvent!({
        body: '{}',
        headers: { 'stripe-signature': 'sig_valid' },
      })

      expect(result!.subscription).toMatchObject({
        productId: 'prod_123',
        priceId: 'price_456',
      })
    })

    it('should map customer.subscription.updated to "renewed"', async () => {
      mockVerifyWebhookSignature.mockReturnValue({
        type: 'customer.subscription.updated',
        data: {
          object: {
            customer: 'cus_123',
            items: { data: [{ price: { product: 'prod_123' }, current_period_end: 1702592000 }] },
            canceled_at: null,
            cancel_at_period_end: false,
          },
        },
      })

      const { paymentProvider } = await import('../bondAdapter.js')

      const result = await paymentProvider.handleWebhookEvent!({
        body: '{}',
        headers: { 'stripe-signature': 'sig_valid' },
      })

      expect(result!.type).toBe('renewed')
    })

    it('should map customer.subscription.deleted to "canceled"', async () => {
      mockVerifyWebhookSignature.mockReturnValue({
        type: 'customer.subscription.deleted',
        data: {
          object: {
            customer: 'cus_123',
            items: { data: [{ price: { product: 'prod_123' }, current_period_end: 1702592000 }] },
            canceled_at: 1701000000,
            cancel_at_period_end: true,
          },
        },
      })

      const { paymentProvider } = await import('../bondAdapter.js')

      const result = await paymentProvider.handleWebhookEvent!({
        body: '{}',
        headers: { 'stripe-signature': 'sig_valid' },
      })

      expect(result!.type).toBe('canceled')
      expect(result!.subscription!.autoRenews).toBe(false)
    })

    it('should map customer.subscription.paused to "paused"', async () => {
      mockVerifyWebhookSignature.mockReturnValue({
        type: 'customer.subscription.paused',
        data: {
          object: {
            customer: 'cus_123',
            items: { data: [{ price: { product: 'prod_123' }, current_period_end: 1702592000 }] },
            canceled_at: null,
            cancel_at_period_end: false,
          },
        },
      })

      const { paymentProvider } = await import('../bondAdapter.js')

      const result = await paymentProvider.handleWebhookEvent!({
        body: '{}',
        headers: { 'stripe-signature': 'sig_valid' },
      })

      expect(result!.type).toBe('paused')
    })

    it('should map customer.subscription.resumed to "renewed"', async () => {
      mockVerifyWebhookSignature.mockReturnValue({
        type: 'customer.subscription.resumed',
        data: {
          object: {
            customer: 'cus_123',
            items: { data: [{ price: { product: 'prod_123' }, current_period_end: 1702592000 }] },
            canceled_at: null,
            cancel_at_period_end: false,
          },
        },
      })

      const { paymentProvider } = await import('../bondAdapter.js')

      const result = await paymentProvider.handleWebhookEvent!({
        body: '{}',
        headers: { 'stripe-signature': 'sig_valid' },
      })

      expect(result!.type).toBe('renewed')
    })

    it('should map customer.subscription.pending_update_applied to "renewed"', async () => {
      mockVerifyWebhookSignature.mockReturnValue({
        type: 'customer.subscription.pending_update_applied',
        data: {
          object: {
            customer: 'cus_123',
            items: { data: [{ price: { product: 'prod_123' }, current_period_end: 1702592000 }] },
            canceled_at: null,
            cancel_at_period_end: false,
          },
        },
      })

      const { paymentProvider } = await import('../bondAdapter.js')

      const result = await paymentProvider.handleWebhookEvent!({
        body: '{}',
        headers: { 'stripe-signature': 'sig_valid' },
      })

      expect(result!.type).toBe('renewed')
    })

    it('should map customer.subscription.pending_update_expired to "expired"', async () => {
      mockVerifyWebhookSignature.mockReturnValue({
        type: 'customer.subscription.pending_update_expired',
        data: {
          object: {
            customer: 'cus_123',
            items: { data: [{ price: { product: 'prod_123' }, current_period_end: 1702592000 }] },
            canceled_at: null,
            cancel_at_period_end: false,
          },
        },
      })

      const { paymentProvider } = await import('../bondAdapter.js')

      const result = await paymentProvider.handleWebhookEvent!({
        body: '{}',
        headers: { 'stripe-signature': 'sig_valid' },
      })

      expect(result!.type).toBe('expired')
    })

    it('should map customer.subscription.trial_will_end to "trial_ending"', async () => {
      mockVerifyWebhookSignature.mockReturnValue({
        type: 'customer.subscription.trial_will_end',
        data: {
          object: {
            customer: 'cus_123',
            items: { data: [{ price: { product: 'prod_123' }, current_period_end: 1702592000 }] },
            canceled_at: null,
            cancel_at_period_end: false,
          },
        },
      })

      const { paymentProvider } = await import('../bondAdapter.js')

      const result = await paymentProvider.handleWebhookEvent!({
        body: '{}',
        headers: { 'stripe-signature': 'sig_valid' },
      })

      expect(result!.type).toBe('trial_ending')
    })

    it('should return event type as-is for non-subscription events', async () => {
      mockVerifyWebhookSignature.mockReturnValue({
        type: 'invoice.payment_succeeded',
        data: { object: {} },
      })

      const { paymentProvider } = await import('../bondAdapter.js')

      const result = await paymentProvider.handleWebhookEvent!({
        body: '{}',
        headers: { 'stripe-signature': 'sig_valid' },
      })

      expect(result).toEqual({ type: 'invoice.payment_succeeded' })
      expect(result!.subscription).toBeUndefined()
    })

    it('should extract subscription data from webhook payload', async () => {
      mockVerifyWebhookSignature.mockReturnValue({
        type: 'customer.subscription.created',
        data: {
          object: {
            customer: 'cus_webhook_customer',
            status: 'active',
            items: {
              data: [{ price: { product: 'prod_webhook' }, current_period_end: 1702592000 }],
            },
            canceled_at: null,
            cancel_at_period_end: false,
          },
        },
      })

      const { paymentProvider } = await import('../bondAdapter.js')

      const result = await paymentProvider.handleWebhookEvent!({
        body: '{}',
        headers: { 'stripe-signature': 'sig_valid' },
      })

      expect(result!.subscription).toEqual({
        customerId: 'cus_webhook_customer',
        productId: 'prod_webhook',
        expiresAt: new Date(1702592000 * 1000).toISOString(),
        autoRenews: true,
        status: 'active',
        isActive: true,
      })
    })

    it('surfaces isActive=false and the normalized status for a past_due renewal-failure event', async () => {
      // A renewal payment failed: Stripe fires a signed customer.subscription.updated
      // with status=past_due and an advanced current_period_end. The webhook path must
      // surface isActive=false so the notification handler does NOT extend entitlement.
      mockVerifyWebhookSignature.mockReturnValue({
        type: 'customer.subscription.updated',
        data: {
          object: {
            customer: 'cus_pastdue',
            status: 'past_due',
            items: {
              data: [{ price: { product: 'prod_123' }, current_period_end: 1702592000 }],
            },
            canceled_at: null,
            cancel_at_period_end: false,
          },
        },
      })

      const { paymentProvider } = await import('../bondAdapter.js')

      const result = await paymentProvider.handleWebhookEvent!({
        body: '{}',
        headers: { 'stripe-signature': 'sig_valid' },
      })

      expect(result!.type).toBe('renewed')
      expect(result!.subscription!.isActive).toBe(false)
      expect(result!.subscription!.status).toBe('past_due')
    })

    it('surfaces isActive=false for an incomplete (unsettled) created subscription', async () => {
      mockVerifyWebhookSignature.mockReturnValue({
        type: 'customer.subscription.created',
        data: {
          object: {
            customer: 'cus_incomplete',
            status: 'incomplete',
            items: {
              data: [{ price: { product: 'prod_123' }, current_period_end: 1702592000 }],
            },
            canceled_at: null,
            cancel_at_period_end: false,
          },
        },
      })

      const { paymentProvider } = await import('../bondAdapter.js')

      const result = await paymentProvider.handleWebhookEvent!({
        body: '{}',
        headers: { 'stripe-signature': 'sig_valid' },
      })

      expect(result!.subscription!.isActive).toBe(false)
      expect(result!.subscription!.status).toBe('pending')
    })

    it('surfaces isActive=true and status active for a settled active subscription', async () => {
      mockVerifyWebhookSignature.mockReturnValue({
        type: 'customer.subscription.updated',
        data: {
          object: {
            customer: 'cus_active',
            status: 'active',
            items: {
              data: [{ price: { product: 'prod_123' }, current_period_end: 1702592000 }],
            },
            canceled_at: null,
            cancel_at_period_end: false,
          },
        },
      })

      const { paymentProvider } = await import('../bondAdapter.js')

      const result = await paymentProvider.handleWebhookEvent!({
        body: '{}',
        headers: { 'stripe-signature': 'sig_valid' },
      })

      expect(result!.subscription!.isActive).toBe(true)
      expect(result!.subscription!.status).toBe('active')
    })

    it('should set autoRenews to false when subscription is deleted', async () => {
      mockVerifyWebhookSignature.mockReturnValue({
        type: 'customer.subscription.deleted',
        data: {
          object: {
            customer: 'cus_123',
            items: { data: [{ price: { product: 'prod_123' }, current_period_end: 1702592000 }] },
            canceled_at: null,
            cancel_at_period_end: false,
          },
        },
      })

      const { paymentProvider } = await import('../bondAdapter.js')

      const result = await paymentProvider.handleWebhookEvent!({
        body: '{}',
        headers: { 'stripe-signature': 'sig_valid' },
      })

      expect(result!.subscription!.autoRenews).toBe(false)
    })

    it('should set autoRenews to false when cancel_at_period_end is true', async () => {
      mockVerifyWebhookSignature.mockReturnValue({
        type: 'customer.subscription.updated',
        data: {
          object: {
            customer: 'cus_123',
            items: { data: [{ price: { product: 'prod_123' }, current_period_end: 1702592000 }] },
            canceled_at: null,
            cancel_at_period_end: true,
          },
        },
      })

      const { paymentProvider } = await import('../bondAdapter.js')

      const result = await paymentProvider.handleWebhookEvent!({
        body: '{}',
        headers: { 'stripe-signature': 'sig_valid' },
      })

      expect(result!.subscription!.autoRenews).toBe(false)
    })

    it('should set autoRenews to false when canceled_at is set', async () => {
      mockVerifyWebhookSignature.mockReturnValue({
        type: 'customer.subscription.updated',
        data: {
          object: {
            customer: 'cus_123',
            items: { data: [{ price: { product: 'prod_123' }, current_period_end: 1702592000 }] },
            canceled_at: 1701000000,
            cancel_at_period_end: false,
          },
        },
      })

      const { paymentProvider } = await import('../bondAdapter.js')

      const result = await paymentProvider.handleWebhookEvent!({
        body: '{}',
        headers: { 'stripe-signature': 'sig_valid' },
      })

      expect(result!.subscription!.autoRenews).toBe(false)
    })

    it('should handle array stripe-signature header', async () => {
      mockVerifyWebhookSignature.mockReturnValue({
        type: 'invoice.created',
        data: { object: {} },
      })

      const { paymentProvider } = await import('../bondAdapter.js')

      await paymentProvider.handleWebhookEvent!({
        body: '{}',
        headers: { 'stripe-signature': ['sig_first', 'sig_second'] },
      })

      expect(mockVerifyWebhookSignature).toHaveBeenCalledWith('{}', 'sig_first')
    })

    it('should handle missing product in webhook subscription items', async () => {
      mockVerifyWebhookSignature.mockReturnValue({
        type: 'customer.subscription.created',
        data: {
          object: {
            customer: 'cus_123',
            items: { data: [{ price: {} }] },
            canceled_at: null,
            cancel_at_period_end: false,
          },
        },
      })

      const { paymentProvider } = await import('../bondAdapter.js')

      const result = await paymentProvider.handleWebhookEvent!({
        body: '{}',
        headers: { 'stripe-signature': 'sig_valid' },
      })

      expect(result!.subscription!.productId).toBeUndefined()
    })

    it('should handle missing period end in webhook subscription items', async () => {
      mockVerifyWebhookSignature.mockReturnValue({
        type: 'customer.subscription.created',
        data: {
          object: {
            customer: 'cus_123',
            items: { data: [{ price: { product: 'prod_123' } }] },
            canceled_at: null,
            cancel_at_period_end: false,
          },
        },
      })

      const { paymentProvider } = await import('../bondAdapter.js')

      const result = await paymentProvider.handleWebhookEvent!({
        body: '{}',
        headers: { 'stripe-signature': 'sig_valid' },
      })

      expect(result!.subscription!.expiresAt).toBeUndefined()
    })

    it('should return null and log error when verification throws', async () => {
      mockVerifyWebhookSignature.mockImplementation(() => {
        throw new Error('Webhook signature verification failed')
      })

      const { paymentProvider } = await import('../bondAdapter.js')

      const result = await paymentProvider.handleWebhookEvent!({
        body: '{}',
        headers: { 'stripe-signature': 'sig_invalid' },
      })

      expect(result).toBeNull()
      expect(mockLogger.error).toHaveBeenCalledWith(
        'Stripe bondAdapter handleWebhookEvent error:',
        expect.any(Error),
      )
    })
  })

  // ─── updateSubscription ──────────────────────────────────────────────────

  describe('updateSubscription', () => {
    it('should create a checkout session with idempotency key when no existing subscription', async () => {
      mockFindByUserId.mockResolvedValue(null)

      const { paymentProvider } = await import('../bondAdapter.js')

      const result = await paymentProvider.updateSubscription!({
        userId: 'user_123',
        newProductId: 'price_new_plan',
      })

      expect(mockCreateCheckoutSession).toHaveBeenCalledWith(
        expect.objectContaining({
          priceId: 'price_new_plan',
          idempotencyKey: expect.any(String),
        }),
      )
      expect(result.updated).toBe(false)
      expect(result.checkoutUrl).toBe('https://checkout.stripe.com/pay/cs_new_session')
    })

    it('should generate a SHA-256 idempotency key from userId + priceId + time window', async () => {
      mockFindByUserId.mockResolvedValue(null)

      const { paymentProvider } = await import('../bondAdapter.js')

      await paymentProvider.updateSubscription!({
        userId: 'user_idempotent',
        newProductId: 'price_plan_x',
      })

      const call = mockCreateCheckoutSession.mock.calls[0][0] as {
        idempotencyKey: string
      }

      // Verify the key is a valid hex SHA-256 hash (64 hex characters)
      expect(call.idempotencyKey).toMatch(/^[a-f0-9]{64}$/)

      // Verify the key is deterministic for the same time window
      const timeWindow = Math.floor(Date.now() / (5 * 60 * 1000))
      const expectedKey = crypto
        .createHash('sha256')
        .update(`checkout:user_idempotent:price_plan_x:1:${timeWindow}`)
        .digest('hex')
      expect(call.idempotencyKey).toBe(expectedKey)
    })

    // Two seat counts in one five-minute window must not collide. If they do,
    // Stripe replays the FIRST session and the buyer checks out for a seat count
    // they did not choose.
    it('gives a different idempotency key to a different seat count', async () => {
      mockFindByUserId.mockResolvedValue(null)
      const { paymentProvider } = await import('../bondAdapter.js')

      await paymentProvider.updateSubscription!({
        userId: 'user_seats',
        newProductId: 'price_team',
        quantity: 3,
      })
      await paymentProvider.updateSubscription!({
        userId: 'user_seats',
        newProductId: 'price_team',
        quantity: 5,
      })

      const calls = mockCreateCheckoutSession.mock.calls as Array<
        [{ idempotencyKey: string; quantity?: number }]
      >
      const three = calls[calls.length - 2]![0]
      const five = calls[calls.length - 1]![0]
      expect(three.quantity).toBe(3)
      expect(five.quantity).toBe(5)
      expect(three.idempotencyKey).not.toBe(five.idempotencyKey)
    })

    it('bills ONE unit when no seat count is given', async () => {
      mockFindByUserId.mockResolvedValue(null)
      const { paymentProvider } = await import('../bondAdapter.js')

      await paymentProvider.updateSubscription!({
        userId: 'user_default_qty',
        newProductId: 'price_solo',
      })

      const call = mockCreateCheckoutSession.mock.calls.at(-1)![0] as { quantity?: number }
      expect(call.quantity).toBeUndefined()
    })

    // The success URL must land on the APP origin, not the API origin: the
    // session cookie is host-only on the app, so a top-level return from
    // checkout.stripe.com to a separate API host carries no credentials and the
    // authenticated verify route answers 401 — the buyer pays and gets an error
    // page with no plan granted.
    it('returns the buyer to the APP origin plan-updated page, never the API origin', async () => {
      mockFindByUserId.mockResolvedValue(null)

      const { paymentProvider } = await import('../bondAdapter.js')

      await paymentProvider.updateSubscription!({
        userId: 'user_url_test',
        newProductId: 'price_abc',
      })

      const call = mockCreateCheckoutSession.mock.calls[0][0] as {
        successUrl: string
      }

      expect(call.successUrl).toBe(
        'https://app.example.com/plan-updated?provider=stripe&sessionId={CHECKOUT_SESSION_ID}',
      )
      expect(call.successUrl).not.toContain('https://api.example.com')
      // The placeholder must reach Stripe verbatim — an encoded
      // %7BCHECKOUT_SESSION_ID%7D is never substituted.
      expect(call.successUrl).toContain('{CHECKOUT_SESSION_ID}')
    })

    it('honors PAYMENTS_PLAN_UPDATED_PATH for apps that route the return page elsewhere', async () => {
      vi.stubEnv('PAYMENTS_PLAN_UPDATED_PATH', '/account/upgraded')
      mockFindByUserId.mockResolvedValue(null)

      const { paymentProvider } = await import('../bondAdapter.js')

      await paymentProvider.updateSubscription!({
        userId: 'user_custom_path',
        newProductId: 'price_abc',
      })

      const call = mockCreateCheckoutSession.mock.calls[0][0] as { successUrl: string }

      expect(call.successUrl).toBe(
        'https://app.example.com/account/upgraded?provider=stripe&sessionId={CHECKOUT_SESSION_ID}',
      )
    })

    // Without these the first purchase has nothing tying the new Stripe
    // customer to the account that paid: no webhook can link `cus_…` to a user,
    // so `stripeCustomerId` stays null forever and metered billing can never
    // charge.
    it('binds the checkout session to the buying user (client_reference_id + metadata.userId)', async () => {
      mockFindByUserId.mockResolvedValue(null)

      const { paymentProvider } = await import('../bondAdapter.js')

      await paymentProvider.updateSubscription!({
        userId: 'user_ref_test',
        newProductId: 'price_abc',
      })

      expect(mockCreateCheckoutSession).toHaveBeenCalledWith(
        expect.objectContaining({
          clientReferenceId: 'user_ref_test',
          metadata: { userId: 'user_ref_test' },
        }),
      )
    })

    it('should use cancelUrl from APP_ORIGIN', async () => {
      mockFindByUserId.mockResolvedValue(null)

      const { paymentProvider } = await import('../bondAdapter.js')

      await paymentProvider.updateSubscription!({
        userId: 'user_123',
        newProductId: 'price_abc',
      })

      const call = mockCreateCheckoutSession.mock.calls[0][0] as {
        cancelUrl: string
      }

      expect(call.cancelUrl).toBe('https://app.example.com')
    })

    it('should update existing subscription instead of creating a new checkout', async () => {
      mockFindByUserId.mockResolvedValue({
        data: { subscriptionId: 'sub_existing' },
        transactionId: 'txn_existing',
      })
      mockGetSubscription.mockResolvedValue({
        ...mockSubscriptionResult,
        id: 'sub_existing',
        items: {
          data: [{ id: 'si_existing_item', price: { product: 'prod_old_plan' } }],
        },
      })
      mockStripeUpdateSubscription.mockResolvedValue({
        ...mockSubscriptionResult,
        id: 'sub_existing',
        items: {
          data: [{ id: 'si_existing_item', price: { product: 'prod_new_plan' } }],
        },
        cancel_at_period_end: false,
      })

      const { paymentProvider } = await import('../bondAdapter.js')

      const result = await paymentProvider.updateSubscription!({
        userId: 'user_with_sub',
        newProductId: 'price_new_plan',
        previousProductId: 'price_old_plan',
      })

      expect(mockFindByUserId).toHaveBeenCalledWith('user_with_sub', 'stripe')
      expect(mockGetSubscription).toHaveBeenCalledWith('sub_existing')
      expect(mockStripeUpdateSubscription).toHaveBeenCalledWith('sub_existing', {
        proration_behavior: 'always_invoice',
        payment_behavior: 'error_if_incomplete',
        items: [
          {
            id: 'si_existing_item',
            price: 'price_new_plan',
            quantity: 1,
          },
        ],
      })
      expect(mockCreateCheckoutSession).not.toHaveBeenCalled()
      expect(result.updated).toBe(true)
    })

    it('applies a NEW seat count when an existing subscriber changes it', async () => {
      mockFindByUserId.mockResolvedValue({ data: { subscriptionId: 'sub_existing' } })
      mockGetSubscription.mockResolvedValue({
        ...mockSubscriptionResult,
        id: 'sub_existing',
        items: { data: [{ id: 'si_existing_item', quantity: 3 }] },
      })
      mockStripeUpdateSubscription.mockResolvedValue({
        ...mockSubscriptionResult,
        id: 'sub_existing',
        items: { data: [{ id: 'si_existing_item', quantity: 5 }] },
      })

      const { paymentProvider } = await import('../bondAdapter.js')
      await paymentProvider.updateSubscription!({
        userId: 'user_with_sub',
        newProductId: 'price_team',
        quantity: 5,
      })

      expect(mockStripeUpdateSubscription).toHaveBeenCalledWith('sub_existing', {
        proration_behavior: 'always_invoice',
        payment_behavior: 'error_if_incomplete',
        items: [{ id: 'si_existing_item', price: 'price_team', quantity: 5 }],
      })
    })

    it('resets the quantity to one when the new plan sells no seats', async () => {
      // Stripe keeps whatever an update omits, so a five-seat team moving to a
      // flat-priced plan would be billed five times over for it.
      mockFindByUserId.mockResolvedValue({ data: { subscriptionId: 'sub_existing' } })
      mockGetSubscription.mockResolvedValue({
        ...mockSubscriptionResult,
        id: 'sub_existing',
        items: { data: [{ id: 'si_existing_item', quantity: 5 }] },
      })
      mockStripeUpdateSubscription.mockResolvedValue({
        ...mockSubscriptionResult,
        id: 'sub_existing',
        items: { data: [{ id: 'si_existing_item', quantity: 1 }] },
      })

      const { paymentProvider } = await import('../bondAdapter.js')
      await paymentProvider.updateSubscription!({
        userId: 'user_with_sub',
        newProductId: 'price_flat_plan',
      })

      expect(mockStripeUpdateSubscription).toHaveBeenCalledWith('sub_existing', {
        proration_behavior: 'always_invoice',
        payment_behavior: 'error_if_incomplete',
        items: [{ id: 'si_existing_item', price: 'price_flat_plan', quantity: 1 }],
      })
    })

    describe('a plan change is a purchase (R134-H1)', () => {
      const withStatus = (status: string): void => {
        mockFindByUserId.mockResolvedValue({ data: { subscriptionId: 'sub_existing' } })
        mockGetSubscription.mockResolvedValue({
          ...mockSubscriptionResult,
          id: 'sub_existing',
          status,
          items: { data: [{ id: 'si_existing_item', price: { product: 'prod_old_plan' } }] },
        })
        mockStripeUpdateSubscription.mockResolvedValue({
          ...mockSubscriptionResult,
          id: 'sub_existing',
          items: { data: [{ id: 'si_existing_item' }] },
          cancel_at_period_end: false,
        })
      }

      it('charges the difference now and fails the update when the charge fails', async () => {
        withStatus('active')
        const { paymentProvider } = await import('../bondAdapter.js')
        await paymentProvider.updateSubscription!({ userId: 'u', newProductId: 'price_up' })
        const sent = mockStripeUpdateSubscription.mock.calls.at(-1)![1] as Record<string, unknown>
        expect(sent.proration_behavior).toBe('always_invoice')
        expect(sent.payment_behavior).toBe('error_if_incomplete')
      })

      it('also updates a trialing subscription', async () => {
        withStatus('trialing')
        const { paymentProvider } = await import('../bondAdapter.js')
        expect(
          (await paymentProvider.updateSubscription!({ userId: 'u', newProductId: 'p' })).updated,
        ).toBe(true)
      })

      it.each(['past_due', 'unpaid', 'incomplete', 'paused'])(
        'refuses to change a %s subscription — no update, and no second checkout beside it',
        async (status) => {
          withStatus(status)
          mockStripeUpdateSubscription.mockClear()
          mockCreateCheckoutSession.mockClear()
          const { paymentProvider } = await import('../bondAdapter.js')
          const result = await paymentProvider.updateSubscription!({
            userId: 'u',
            newProductId: 'price_up',
          })
          expect(result).toEqual({ updated: false })
          expect(mockStripeUpdateSubscription).not.toHaveBeenCalled()
          expect(mockCreateCheckoutSession).not.toHaveBeenCalled()
        },
      )

      it.each(['canceled', 'incomplete_expired'])(
        'a %s subscription is over: the buyer goes to a new checkout, nothing is updated',
        async (status) => {
          withStatus(status)
          mockStripeUpdateSubscription.mockClear()
          mockCreateCheckoutSession.mockClear()
          const { paymentProvider } = await import('../bondAdapter.js')
          const result = await paymentProvider.updateSubscription!({
            userId: 'u',
            newProductId: 'price_up',
          })
          expect(mockStripeUpdateSubscription).not.toHaveBeenCalled()
          expect(mockCreateCheckoutSession).toHaveBeenCalled()
          expect(result.checkoutUrl).toBeTruthy()
        },
      )
    })

    it('should return subscription details when updating an existing subscription', async () => {
      const periodEnd = 1702592000
      mockFindByUserId.mockResolvedValue({
        data: { subscriptionId: 'sub_existing' },
      })
      mockGetSubscription.mockResolvedValue({
        ...mockSubscriptionResult,
        id: 'sub_existing',
        items: { data: [{ id: 'si_item', price: { product: 'prod_old' } }] },
      })
      mockStripeUpdateSubscription.mockResolvedValue({
        ...mockSubscriptionResult,
        id: 'sub_existing',
        items: {
          // Stripe API 2025+ reports the period end on the subscription ITEM;
          // the shipped `SubscriptionResult.items.data[]` element type does not
          // model it yet (the adapter reads it through a Record cast), so this
          // fixture feeds the real Stripe shape.
          data: [
            {
              id: 'si_item',
              price: { product: 'prod_new' },
              current_period_end: periodEnd,
            } as SubscriptionResult['items']['data'][number] & { current_period_end: number },
          ],
        },
        cancel_at_period_end: false,
      })

      const { paymentProvider } = await import('../bondAdapter.js')

      const result = await paymentProvider.updateSubscription!({
        userId: 'user_details',
        newProductId: 'price_new',
      })

      expect(result.updated).toBe(true)
      expect(result.subscription).toBeDefined()
      expect(result.subscription!.expiresAt).toBe(new Date(periodEnd * 1000).toISOString())
      expect(result.subscription!.autoRenews).toBe(true)
    })

    it('returns the paid-through date from the normalized Stripe subscription', async () => {
      const periodEnd = 1702592000
      mockFindByUserId.mockResolvedValue({ data: { subscriptionId: 'sub_existing' } })
      const normalized = {
        ...mockSubscriptionResult,
        id: 'sub_existing',
        current_period_end: periodEnd,
        items: { data: [{ id: 'si_item', price: { product: 'prod_new' } }] },
      }
      mockGetSubscription.mockResolvedValue(normalized)
      mockStripeUpdateSubscription.mockResolvedValue(normalized)
      const { paymentProvider } = await import('../bondAdapter.js')
      const result = await paymentProvider.updateSubscription?.({
        userId: 'user_details',
        newProductId: 'price_new',
      })
      expect(result?.subscription?.expiresAt).toBe(new Date(periodEnd * 1000).toISOString())
    })

    it('should fall through to checkout when subscription has no items', async () => {
      mockFindByUserId.mockResolvedValue({
        data: { subscriptionId: 'sub_empty_items' },
      })
      mockGetSubscription.mockResolvedValue({
        ...mockSubscriptionResult,
        id: 'sub_empty_items',
        items: { data: [] },
      })

      const { paymentProvider } = await import('../bondAdapter.js')

      const result = await paymentProvider.updateSubscription!({
        userId: 'user_empty',
        newProductId: 'price_new',
      })

      expect(mockCreateCheckoutSession).toHaveBeenCalled()
      expect(result.updated).toBe(false)
      expect(result.checkoutUrl).toBeDefined()
    })

    it('should return { updated: false } when checkout session creation fails', async () => {
      mockFindByUserId.mockResolvedValue(null)
      mockCreateCheckoutSession.mockResolvedValue({
        id: '',
        url: null,
      })

      const { paymentProvider } = await import('../bondAdapter.js')

      const result = await paymentProvider.updateSubscription!({
        userId: 'user_fail',
        newProductId: 'price_fail',
      })

      expect(result).toEqual({ updated: false })
    })

    it('should return { updated: false } and log error when an exception is thrown', async () => {
      mockFindByUserId.mockRejectedValue(new Error('Database error'))

      const { paymentProvider } = await import('../bondAdapter.js')

      const result = await paymentProvider.updateSubscription!({
        userId: 'user_error',
        newProductId: 'price_error',
      })

      expect(result).toEqual({ updated: false })
      expect(mockLogger.error).toHaveBeenCalledWith(
        'Stripe bondAdapter updateSubscription error:',
        expect.any(Error),
      )
    })

    it('RETHROWS a config-not-configured error instead of swallowing it to { updated: false } [ambiguous-failure]', async () => {
      mockFindByUserId.mockRejectedValue(configNotConfiguredError('STRIPE_SECRET_KEY', 'payments'))

      const { paymentProvider } = await import('../bondAdapter.js')

      await expect(
        paymentProvider.updateSubscription!({ userId: 'user_x', newProductId: 'price_x' }),
      ).rejects.toMatchObject({ statusCode: 503, errorKey: 'config.notConfigured' })
      expect(mockLogger.error).not.toHaveBeenCalled()
    })

    it('should fall back to ORIGIN env var when API_ORIGIN and APP_ORIGIN are not set', async () => {
      vi.stubEnv('API_ORIGIN', '')
      vi.stubEnv('APP_ORIGIN', '')
      vi.stubEnv('ORIGIN', 'https://fallback.example.com')
      mockFindByUserId.mockResolvedValue(null)

      const { paymentProvider } = await import('../bondAdapter.js')

      await paymentProvider.updateSubscription!({
        userId: 'user_fallback',
        newProductId: 'price_fb',
      })

      const call = mockCreateCheckoutSession.mock.calls[0][0] as {
        successUrl: string
        cancelUrl: string
      }

      expect(call.successUrl).toContain('https://fallback.example.com')
      expect(call.cancelUrl).toBe('https://fallback.example.com')
    })

    it('warns when no app origin is configured (a deployed buyer would land on localhost)', async () => {
      vi.stubEnv('API_ORIGIN', '')
      vi.stubEnv('APP_ORIGIN', '')
      vi.stubEnv('ORIGIN', '')
      mockFindByUserId.mockResolvedValue(null)

      const { paymentProvider } = await import('../bondAdapter.js')

      await paymentProvider.updateSubscription!({
        userId: 'user_no_origin',
        newProductId: 'price_fb',
      })

      const call = mockCreateCheckoutSession.mock.calls[0][0] as { successUrl: string }

      expect(call.successUrl).toContain('http://localhost:3000/plan-updated')
      expect(mockLogger.warn).toHaveBeenCalledWith(expect.stringContaining('APP_ORIGIN/ORIGIN'))
    })
  })

  // ─── cancelSubscription ──────────────────────────────────────────────────

  describe('cancelSubscription', () => {
    it('should call updateSubscription with cancel_at_period_end', async () => {
      mockFindByUserId.mockResolvedValue({
        data: { subscriptionId: 'sub_to_cancel' },
      })
      mockGetSubscription.mockResolvedValue({
        ...mockSubscriptionResult,
        id: 'sub_to_cancel',
      })
      mockStripeUpdateSubscription.mockResolvedValue({
        ...mockSubscriptionResult,
        id: 'sub_to_cancel',
        cancel_at_period_end: true,
      })

      const { paymentProvider } = await import('../bondAdapter.js')

      const result = await paymentProvider.cancelSubscription!({ userId: 'user_cancel' })

      expect(mockFindByUserId).toHaveBeenCalledWith('user_cancel', 'stripe')
      expect(mockGetSubscription).toHaveBeenCalledWith('sub_to_cancel')
      expect(mockStripeUpdateSubscription).toHaveBeenCalledWith('sub_to_cancel', {
        cancel_at_period_end: true,
      })
      expect(result).toBe(true)
    })

    it('should return false when no payment record service is available', async () => {
      // Override the bond mock to return null for records
      const { get } = await import('@molecule/api-bond')
      vi.mocked(get).mockReturnValueOnce(null)

      const { paymentProvider } = await import('../bondAdapter.js')

      const result = await paymentProvider.cancelSubscription!({ userId: 'user_no_records' })

      expect(result).toBe(false)
    })

    it('should return false when no subscription is found for the user', async () => {
      mockFindByUserId.mockResolvedValue(null)

      const { paymentProvider } = await import('../bondAdapter.js')

      const result = await paymentProvider.cancelSubscription!({ userId: 'user_no_sub' })

      expect(result).toBe(false)
      expect(mockGetSubscription).not.toHaveBeenCalled()
    })

    it('should return false when payment record has no subscriptionId', async () => {
      mockFindByUserId.mockResolvedValue({
        data: { someOtherField: 'value' },
      })

      const { paymentProvider } = await import('../bondAdapter.js')

      const result = await paymentProvider.cancelSubscription!({ userId: 'user_no_sub_id' })

      expect(result).toBe(false)
      expect(mockGetSubscription).not.toHaveBeenCalled()
    })

    it('should return false when getSubscription returns null', async () => {
      mockFindByUserId.mockResolvedValue({
        data: { subscriptionId: 'sub_gone' },
      })
      mockGetSubscription.mockResolvedValue(null as unknown as SubscriptionResult)

      const { paymentProvider } = await import('../bondAdapter.js')

      const result = await paymentProvider.cancelSubscription!({ userId: 'user_gone_sub' })

      expect(result).toBe(false)
      expect(mockStripeUpdateSubscription).not.toHaveBeenCalled()
    })

    it('should return false and log error when an exception is thrown', async () => {
      mockFindByUserId.mockRejectedValue(new Error('Cancel failed'))

      const { paymentProvider } = await import('../bondAdapter.js')

      const result = await paymentProvider.cancelSubscription!({ userId: 'user_error' })

      expect(result).toBe(false)
      expect(mockLogger.error).toHaveBeenCalledWith(
        'Stripe bondAdapter cancelSubscription error:',
        expect.any(Error),
      )
    })

    it('RETHROWS a config-not-configured error instead of swallowing it to false [ambiguous-failure]', async () => {
      mockFindByUserId.mockRejectedValue(configNotConfiguredError('STRIPE_SECRET_KEY', 'payments'))

      const { paymentProvider } = await import('../bondAdapter.js')

      await expect(paymentProvider.cancelSubscription!({ userId: 'user_x' })).rejects.toMatchObject(
        {
          statusCode: 503,
          errorKey: 'config.notConfigured',
        },
      )
      expect(mockLogger.error).not.toHaveBeenCalled()
    })
  })

  // ─── Provider metadata ──────────────────────────────────────────────────

  describe('provider metadata', () => {
    it('should have providerName set to "stripe"', async () => {
      const { paymentProvider } = await import('../bondAdapter.js')
      expect(paymentProvider.providerName).toBe('stripe')
    })

    it('should have verifyFlow set to "subscription"', async () => {
      const { paymentProvider } = await import('../bondAdapter.js')
      expect(paymentProvider.verifyFlow).toBe('subscription')
    })

    it('should have notificationFlow set to "webhook"', async () => {
      const { paymentProvider } = await import('../bondAdapter.js')
      expect(paymentProvider.notificationFlow).toBe('webhook')
    })
  })
})
