/**
 * Saved payment-method service.
 *
 * All persistence goes through abstract `DataStore` methods (`@molecule/api-database`)
 * and all provider calls go through the abstract `payments` bond — there are no
 * direct Stripe SDK imports in this package.
 *
 * @module
 */

// Side-effect import: registers this resource's secret definitions so the
// runtime registry is populated even when service.js is imported directly
// (not through the package barrel).
import { createHash, randomUUID } from 'node:crypto'

import './secrets.js'

import { get } from '@molecule/api-bond'
import {
  create as dbCreate,
  deleteById,
  findMany,
  findOne,
  hasPool,
  updateMany,
} from '@molecule/api-database'
import { logger } from '@molecule/api-logger'
import type {
  PaymentProvider,
  PaymentRecordService,
  ProviderPaymentMethod,
} from '@molecule/api-payments'

import { withPaymentMethodOwner } from './owner-transaction.js'
import type { PaymentMethod, PaymentMethodRow, SetupIntentResponse } from './types.js'
import { toPaymentMethod } from './utilities.js'

/**
 * The provider name used by this resource. Currently fixed to `stripe` —
 * a future cross-rail rollout would dispatch on the user's selection.
 */
export const PROVIDER_NAME = 'stripe' as const

/**
 * The database table name for saved payment methods.
 */
export const TABLE_NAME = 'payment_methods'
const CUSTOMERS = 'payment_method_customers'

interface StoredCustomer {
  userId: string
  provider: string
  customerId: string
}

/** Expected errors from the saved-card service and its provider. */
class PaymentMethodError extends Error {
  readonly errorKey: string
  constructor(
    readonly statusCode: number,
    key: string,
    message: string,
  ) {
    super(message)
    this.errorKey = `paymentMethod.error.${key}`
  }
}

/** Read the owner and payment rail's persisted customer association. */
function findStoredCustomer(userId: string): Promise<StoredCustomer | null> {
  return findOne<StoredCustomer>(CUSTOMERS, [
    { field: 'userId', operator: '=', value: userId },
    { field: 'provider', operator: '=', value: PROVIDER_NAME },
  ])
}

/**
 * Looks up a user's existing provider customer ID across their saved methods.
 *
 * Saved methods all belong to the same provider customer, so any row will do.
 *
 * @param userId - The owning user.
 * @returns The provider customer ID, or `null` if the user has none yet.
 */
async function findExistingCustomerId(userId: string): Promise<string | null> {
  const rows = await findMany<PaymentMethodRow>(TABLE_NAME, {
    where: [
      { field: 'userId', operator: '=', value: userId },
      { field: 'provider', operator: '=', value: PROVIDER_NAME },
    ],
    limit: 1,
  })
  if (rows[0]?.providerCustomerId) return rows[0].providerCustomerId
  const records = get<PaymentRecordService>('paymentRecords')
  const payment = records?.findByUserId ? await records.findByUserId(userId, PROVIDER_NAME) : null
  const data = payment?.data as { customerId?: unknown } | undefined
  return typeof data?.customerId === 'string' ? data.customerId || null : null
}

/**
 * Returns the bonded payments provider, throwing if none is wired.
 *
 * @returns The `PaymentProvider` bonded under `('payments', 'stripe')`.
 */
function getPaymentsProvider(): PaymentProvider | undefined {
  return get<PaymentProvider>('payments', PROVIDER_NAME)
}

/**
 * Creates a SetupIntent for the saved-card flow.
 *
 * Reuses the user's provider customer ID if one already exists; otherwise the
 * provider creates a new customer and the resulting ID is returned to the
 * client (and persisted on the next `attachPaymentMethod` call).
 *
 * @param userId - The user the SetupIntent is being created for.
 * @returns The SetupIntent payload to forward to the frontend SDK.
 */
export async function createSetupIntent(userId: string): Promise<SetupIntentResponse> {
  const provider = getPaymentsProvider()
  if (!provider?.createSetupIntent) {
    throw new PaymentMethodError(
      503,
      'setupIntentFailed',
      'A payment method setup provider is not configured.',
    )
  }
  const create = provider.createSetupIntent.bind(provider)
  return withPaymentMethodOwner(userId, async () => {
    const stored = await findStoredCustomer(userId)
    const customerId = stored?.customerId ?? (await findExistingCustomerId(userId)) ?? undefined
    const idempotencyKey = createHash('sha256')
      .update(`payment-method-intent:${userId}:${Math.floor(Date.now() / 300000)}`)
      .digest('hex')
    const intent = await create({ customerId, idempotencyKey, metadata: { userId } })
    if (
      !intent.customerId ||
      (customerId && customerId !== intent.customerId) ||
      !intent.clientSecret ||
      !intent.id
    ) {
      throw new PaymentMethodError(
        502,
        'setupIntentFailed',
        'The payment provider returned an invalid setup intent.',
      )
    }
    if (!stored) {
      const result = await dbCreate<StoredCustomer>(CUSTOMERS, {
        userId,
        provider: PROVIDER_NAME,
        customerId: intent.customerId,
      })
      if (result.data?.customerId !== intent.customerId) {
        throw new PaymentMethodError(
          409,
          'setupIntentFailed',
          'The payment provider customer has changed.',
        )
      }
    }
    return {
      id: intent.id,
      clientSecret: intent.clientSecret,
      customerId: intent.customerId,
      provider: PROVIDER_NAME,
    }
  })
}

/**
 * Records a saved payment method after the SetupIntent confirms client-side.
 *
 * Looks the payment method up via the bonded payments provider to capture
 * brand/last4/exp, then persists it. If the user has no other saved methods,
 * the new method is marked as default.
 *
 * @param userId - The owning user.
 * @param providerPaymentMethodId - The payment-method ID returned by the frontend SDK.
 * @returns The persisted payment method.
 */
export async function attachPaymentMethod(
  userId: string,
  providerPaymentMethodId: string,
): Promise<PaymentMethod> {
  const provider = getPaymentsProvider()
  if (!provider?.getPaymentMethod) {
    throw new PaymentMethodError(
      503,
      'attachFailed',
      'A payment method provider is not configured.',
    )
  }
  const fetchMethod = provider.getPaymentMethod.bind(provider)
  return withPaymentMethodOwner(userId, async () => {
    const stored = await findStoredCustomer(userId)
    const customerId = stored?.customerId ?? (await findExistingCustomerId(userId))
    const pm: (ProviderPaymentMethod & { customerId?: string }) | null =
      await fetchMethod(providerPaymentMethodId)
    if (!customerId || !pm || pm.id !== providerPaymentMethodId || pm.customerId !== customerId) {
      throw new PaymentMethodError(404, 'notFound', 'Payment method not found.')
    }
    const existing = await findOne<PaymentMethodRow>(TABLE_NAME, [
      { field: 'providerPaymentMethodId', operator: '=', value: providerPaymentMethodId },
    ])
    if (existing) {
      if (existing.userId !== userId)
        throw new PaymentMethodError(404, 'notFound', 'Payment method not found.')
      return toPaymentMethod(existing)
    }

    const existingForUser = await findMany<PaymentMethodRow>(TABLE_NAME, {
      where: [
        { field: 'userId', operator: '=', value: userId },
        { field: 'provider', operator: '=', value: PROVIDER_NAME },
      ],
      limit: 1,
    })
    const result = await dbCreate<PaymentMethodRow>(TABLE_NAME, {
      id: randomUUID(),
      userId,
      provider: PROVIDER_NAME,
      providerCustomerId: customerId,
      providerPaymentMethodId: pm.id,
      last4: pm.last4,
      brand: pm.brand,
      expMonth: pm.expMonth,
      expYear: pm.expYear,
      isDefault: existingForUser.length === 0,
    })
    if (!result.data) throw new Error('Failed to persist payment method')
    return toPaymentMethod(result.data)
  })
}

/**
 * Lists every saved payment method for a user, newest first.
 *
 * @param userId - The owning user.
 * @returns The user's saved payment methods.
 */
export async function listPaymentMethods(userId: string): Promise<PaymentMethod[]> {
  const rows = await findMany<PaymentMethodRow>(TABLE_NAME, {
    where: [{ field: 'userId', operator: '=', value: userId }],
    orderBy: [
      { field: 'createdAt', direction: 'desc' },
      { field: 'id', direction: 'desc' },
    ],
  })
  return rows.map(toPaymentMethod)
}

/**
 * Looks up a single saved payment method, enforcing ownership.
 *
 * @param id - The payment-method row ID.
 * @param userId - The user expected to own the row.
 * @returns The payment method, or `null` if not found / not owned by `userId`.
 */
export async function getPaymentMethod(id: string, userId: string): Promise<PaymentMethod | null> {
  if (hasPool()) {
    const digits = id
      .replace(/^urn:uuid:|^uuid:/g, '')
      .replace(/^\{+|\}+$/g, '')
      .replaceAll('-', '')
    if (!/^[a-f\d]{32}$/i.test(digits)) return null
    id = digits
      .replace(/^(........)(....)(....)(....)(............)$/, '$1-$2-$3-$4-$5')
      .toLowerCase()
  }
  const row = await findOne<PaymentMethodRow>(TABLE_NAME, [
    { field: 'id', operator: '=', value: id },
    { field: 'userId', operator: '=', value: userId },
  ])
  if (!row) return null
  if (row.userId !== userId) return null
  return toPaymentMethod(row)
}

/**
 * Marks a payment method as the user's default, clearing the flag from any
 * other saved methods belonging to the same user.
 *
 * @param userId - The owning user.
 * @param id - The payment-method row to promote.
 * @returns The updated default payment method, or `null` if not found / not owned.
 */
export async function setDefaultPaymentMethod(
  userId: string,
  id: string,
): Promise<PaymentMethod | null> {
  return withPaymentMethodOwner(userId, async () => {
    const target = await getPaymentMethod(id, userId)
    if (!target || target.isDefault) return target
    const owner = { field: 'userId', operator: '=' as const, value: userId }
    await updateMany(TABLE_NAME, [owner, { field: 'isDefault', operator: '=', value: true }], {
      isDefault: false,
    })
    await updateMany(TABLE_NAME, [owner, { field: 'id', operator: '=', value: id }], {
      isDefault: true,
    })
    return getPaymentMethod(id, userId)
  })
}

/**
 * Deletes a saved payment method, detaching it from the provider first.
 *
 * The local row is removed even if the provider detach call fails — the
 * provider error is logged but does not abort the delete (orphaned records at
 * the provider are preferable to a method we can't remove from our own UI).
 *
 * @param id - The payment-method row to delete.
 * @param userId - The user expected to own the row.
 * @returns `true` on success, `false` if the row was not found or not owned by `userId`.
 */
export async function deletePaymentMethod(id: string, userId: string): Promise<boolean> {
  return withPaymentMethodOwner(userId, async () => {
    const row = await getPaymentMethod(id, userId)
    if (!row) return false
    const provider = get<PaymentProvider>('payments', row.provider)
    if (provider?.detachPaymentMethod) {
      try {
        const ok = await provider.detachPaymentMethod(row.providerPaymentMethodId)
        if (!ok) logger.warn('The payment provider declined a stored card detach.')
      } catch (_error) {
        logger.warn('The payment provider could not detach a stored card.')
      }
    }
    await deleteById(TABLE_NAME, row.id)
    return true
  })
}
