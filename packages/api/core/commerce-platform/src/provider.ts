/**
 * Commerce platform bond accessor and convenience functions.
 *
 * Bond packages (e.g. `@molecule/api-commerce-platform-shopify`) export a
 * `provider`; the application bonds it with `setProvider()` at startup and
 * calls the convenience functions (or `requireProvider()`).
 *
 * @module
 */

import {
  bond,
  expectBond,
  get as bondGet,
  isBonded,
  require as bondRequire,
} from '@molecule/api-bond'

import type {
  CommerceCustomer,
  CommerceListOptions,
  CommerceOrder,
  CommerceOrderPage,
  CommercePlatformProvider,
  CommerceProduct,
  CommerceProductPage,
} from './types.js'

/** The bond category commerce platform providers are registered under. */
export const BOND_TYPE = 'commerce-platform'
expectBond(BOND_TYPE)

/**
 * Registers a commerce platform provider as the active singleton. Called
 * once during application startup with a bond package's `provider`.
 *
 * @param provider - The commerce platform provider implementation to bond.
 */
export const setProvider = (provider: CommercePlatformProvider): void => {
  bond(BOND_TYPE, provider)
}

/**
 * Retrieves the bonded commerce platform provider, or `undefined` when none
 * is bonded. Use `requireProvider()` on paths that must reach the platform.
 *
 * @returns The bonded provider, or `undefined`.
 */
export const getProvider = (): CommercePlatformProvider | undefined => {
  return bondGet<CommercePlatformProvider>(BOND_TYPE)
}

/**
 * Checks whether a commerce platform provider is currently bonded.
 *
 * @returns `true` if a commerce platform provider is bonded.
 */
export const hasProvider = (): boolean => {
  return isBonded(BOND_TYPE)
}

/**
 * Retrieves the bonded commerce platform provider, throwing if none is bonded.
 *
 * @returns The bonded provider.
 * @throws {Error} If no commerce platform provider has been bonded.
 */
export const requireProvider = (): CommercePlatformProvider => {
  return bondRequire<CommercePlatformProvider>(BOND_TYPE)
}

/**
 * Lists one page of products through the bonded provider.
 *
 * @param options - Page size, the previous page's `nextCursor`, and a filter
 *   in the platform's own search syntax.
 * @returns The products on the page and the cursor of the next page, if any.
 * @throws {Error} If no provider has been bonded or the platform gave no answer.
 */
export const listProducts = async (options?: CommerceListOptions): Promise<CommerceProductPage> => {
  return requireProvider().listProducts(options)
}

/**
 * Reads one product, with every variant, through the bonded provider.
 *
 * @param id - The product's platform id.
 * @returns The product, or `null` when no product has that id.
 * @throws {Error} If no provider has been bonded or the platform gave no answer.
 */
export const getProduct = async (id: string): Promise<CommerceProduct | null> => {
  return requireProvider().getProduct(id)
}

/**
 * Lists one page of orders, newest first, through the bonded provider.
 *
 * @param options - Page size, the previous page's `nextCursor`, and a filter
 *   in the platform's own search syntax.
 * @returns The orders on the page and the cursor of the next page, if any.
 * @throws {Error} If no provider has been bonded or the platform gave no answer.
 */
export const listOrders = async (options?: CommerceListOptions): Promise<CommerceOrderPage> => {
  return requireProvider().listOrders(options)
}

/**
 * Reads one order, with every line item, through the bonded provider.
 *
 * @param id - The order's platform id.
 * @returns The order, or `null` when no order has that id.
 * @throws {Error} If no provider has been bonded or the platform gave no answer.
 */
export const getOrder = async (id: string): Promise<CommerceOrder | null> => {
  return requireProvider().getOrder(id)
}

/**
 * Reads one customer through the bonded provider.
 *
 * @param id - The customer's platform id.
 * @returns The customer, or `null` when no customer has that id.
 * @throws {Error} If no provider has been bonded or the platform gave no answer.
 */
export const getCustomer = async (id: string): Promise<CommerceCustomer | null> => {
  return requireProvider().getCustomer(id)
}
