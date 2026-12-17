/**
 * Customers: read one.
 *
 * @module
 */

import type { CommerceCustomer } from '@molecule/api-commerce-platform'

import { shopifyGraphql } from './client.js'
import { toShopifyGid } from './ids.js'
import { mapCustomer } from './mapping.js'
import { GET_CUSTOMER } from './queries.js'

/**
 * Reads one customer.
 * @param id - The customer's global id (`gid://shopify/Customer/123`) or numeric id.
 * @returns The customer, or `null` when none has that id (or the id cannot name a customer).
 */
export const getCustomer = async (id: string): Promise<CommerceCustomer | null> => {
  const operation = 'getCustomer'
  const gid = toShopifyGid(id, 'Customer')
  if (!gid) return null
  const data = await shopifyGraphql({ operation, query: GET_CUSTOMER, variables: { id: gid } })
  if (data.customer === null || data.customer === undefined) return null
  return mapCustomer(operation, data.customer, 'customer')
}
