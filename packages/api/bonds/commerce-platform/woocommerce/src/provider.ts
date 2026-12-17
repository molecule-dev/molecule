/**
 * WooCommerce commerce platform provider implementation.
 *
 * @module
 */

import type { CommercePlatformProvider } from '@molecule/api-commerce-platform'

import { getCustomer } from './customers.js'
import { getOrder, listOrders } from './orders.js'
import { getProduct, listProducts } from './products.js'

/**
 * The WooCommerce commerce platform provider. Configuration is read from the
 * environment on each call (`WOOCOMMERCE_URL`, `WOOCOMMERCE_CONSUMER_KEY`,
 * `WOOCOMMERCE_CONSUMER_SECRET`, `WOOCOMMERCE_BASE_URL`), never at import time.
 */
export const provider: CommercePlatformProvider = {
  name: 'woocommerce',
  listProducts,
  getProduct,
  listOrders,
  getOrder,
  getCustomer,
}
