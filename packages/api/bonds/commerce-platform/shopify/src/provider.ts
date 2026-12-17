/**
 * Shopify commerce platform provider implementation.
 *
 * @module
 */

import type { CommercePlatformProvider } from '@molecule/api-commerce-platform'

import { getCustomer } from './customers.js'
import { getOrder, listOrders } from './orders.js'
import { getProduct, listProducts } from './products.js'

/**
 * The Shopify commerce platform provider. Configuration is read from the
 * environment on each call (`SHOPIFY_STORE_DOMAIN`, `SHOPIFY_ACCESS_TOKEN`
 * or `SHOPIFY_CLIENT_ID` + `SHOPIFY_CLIENT_SECRET`, `SHOPIFY_API_VERSION`,
 * `SHOPIFY_BASE_URL`), never at import time.
 */
export const provider: CommercePlatformProvider = {
  name: 'shopify',
  listProducts,
  getProduct,
  listOrders,
  getOrder,
  getCustomer,
}
