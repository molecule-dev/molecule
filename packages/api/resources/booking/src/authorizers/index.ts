/**
 * Booking authorization registry.
 *
 * When no authorizer is registered for a `resourceType` (or `'*'`), booking
 * creation allows any authenticated user and existing-booking operations
 * (`read`, `confirm`, `complete`, `cancel`, `reschedule`) enforce owner-only
 * access (`booking.userId === userId`). Register a {@link BookingAuthorizer}
 * to validate targets or separate requester and approver roles.
 *
 * @module
 */

import type {
  BookingAuthorizationContext,
  BookingAuthorizationDecision,
  BookingAuthorizer,
} from '../types.js'

const AUTHORIZERS_KEY = Symbol.for('@molecule/api-resource-booking/authorizers')

/**
 * Returns the process-wide booking authorizer map keyed by `resourceType` or `'*'`.
 *
 * @returns Shared authorizer map.
 */
function getAuthorizerMap(): Map<string, BookingAuthorizer> {
  const holder = globalThis as typeof globalThis & {
    [AUTHORIZERS_KEY]?: Map<string, BookingAuthorizer>
  }
  holder[AUTHORIZERS_KEY] ??= new Map<string, BookingAuthorizer>()
  return holder[AUTHORIZERS_KEY]
}

/**
 * Registers a {@link BookingAuthorizer} for `resourceType` (or `'*'` as a wildcard fallback).
 *
 * @param resourceType - Target resource type slug (for example `'tool'`, `'room'`, or `'*'`).
 * @param authorizer - Policy callback returning `'allow'`, `'deny'`, `'not_found'`, or a boolean.
 */
export function registerBookingAuthorizer(
  resourceType: string,
  authorizer: BookingAuthorizer,
): void {
  getAuthorizerMap().set(resourceType, authorizer)
}

/**
 * Removes a previously registered {@link BookingAuthorizer} for `resourceType`.
 *
 * @param resourceType - Target resource type slug (or `'*'`) to unregister.
 */
export function unregisterBookingAuthorizer(resourceType: string): void {
  getAuthorizerMap().delete(resourceType)
}

/**
 * Removes all registered booking authorizers. Intended for tests and teardown.
 */
export function clearBookingAuthorizers(): void {
  getAuthorizerMap().clear()
}

/**
 * Returns the {@link BookingAuthorizer} registered for `resourceType`, falling back to `'*'`.
 *
 * @param resourceType - Target resource type slug.
 * @returns Matching authorizer, or `undefined` when default owner-only rules apply.
 */
export function getBookingAuthorizer(resourceType: string): BookingAuthorizer | undefined {
  const map = getAuthorizerMap()
  return map.get(resourceType) ?? map.get('*')
}

/**
 * Normalizes a raw {@link BookingAuthorizationDecision} into a canonical verdict.
 *
 * @param decision - Raw value returned by a booking authorizer.
 * @returns `'allow'`, `'deny'`, or `'not_found'`.
 */
function normalizeDecision(decision: BookingAuthorizationDecision): 'allow' | 'deny' | 'not_found' {
  if (decision === true || decision === 'allow') return 'allow'
  if (decision === 'not_found') return 'not_found'
  return 'deny'
}

/**
 * Evaluates booking authorization using the registered authorizer for `ctx.resourceType`
 * (or `'*'`), falling back to default owner-only rules when none is registered.
 *
 * @param ctx - Booking authorization context.
 * @returns `'allow'`, `'deny'` (403), or `'not_found'` (404).
 */
export async function authorizeBookingAction(
  ctx: BookingAuthorizationContext,
): Promise<'allow' | 'deny' | 'not_found'> {
  const authorizer = getBookingAuthorizer(ctx.resourceType)
  if (!authorizer) {
    if (ctx.action === 'book') return 'allow'
    return ctx.booking && ctx.booking.userId === ctx.userId ? 'allow' : 'deny'
  }
  return normalizeDecision(await authorizer(ctx))
}
