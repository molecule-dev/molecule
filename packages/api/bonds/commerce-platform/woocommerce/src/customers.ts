/**
 * Customers: read one by id.
 *
 * @module
 */

import type { CommerceCustomer } from '@molecule/api-commerce-platform'

import { wooGetOrNull } from './client.js'
import { toWooId } from './ids.js'
import { mapCustomer } from './mapping.js'

/**
 * Reads one customer.
 * @param id - The customer's WordPress user id (`'123'`); a guest order's customer id `0` names no one.
 * @returns The customer, or `null` when no customer has that id.
 */
export const getCustomer = async (id: string): Promise<CommerceCustomer | null> => {
  const operation = 'getCustomer'
  const customerId = toWooId(id)
  if (!customerId) return null
  const result = await wooGetOrNull({ operation, path: `/customers/${customerId}` })
  return result ? mapCustomer(operation, result.data, 'customer') : null
}
