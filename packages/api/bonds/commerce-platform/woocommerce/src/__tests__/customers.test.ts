/**
 * Tests for reading a customer.
 *
 * @module
 */

import { describe, expect, it, vi } from 'vitest'

vi.mock('@molecule/api-analytics', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  trackBondFailure: vi.fn(),
}))

import { getCustomer } from '../customers.js'
import {
  customerRecord,
  invalidIdResponse,
  jsonResponse,
  mockFetch,
  rejectionOf,
  route,
  useWooTestEnv,
} from './helpers.js'

describe('getCustomer', () => {
  useWooTestEnv()

  it('maps a customer to the core shape', async () => {
    route({ '/customers/7': jsonResponse(200, customerRecord()) })
    await expect(getCustomer('7')).resolves.toEqual({
      id: '7',
      email: 'ada@example.com',
      firstName: 'Ada',
      lastName: 'Lovelace',
      phone: '+14155550100',
    })
  })

  it('falls back to the billing email and names', async () => {
    route({
      '/customers/7': jsonResponse(
        200,
        customerRecord({ email: '', first_name: '', last_name: null }),
      ),
    })
    await expect(getCustomer('7')).resolves.toEqual({
      id: '7',
      email: 'billing@example.com',
      firstName: 'A',
      lastName: 'L',
      phone: '+14155550100',
    })
  })

  it('omits fields that are empty everywhere', async () => {
    route({
      '/customers/7': jsonResponse(200, {
        id: 7,
        email: '',
        first_name: '',
        last_name: '',
        billing: { first_name: '', last_name: '', email: '', phone: '' },
      }),
    })
    await expect(getCustomer('7')).resolves.toEqual({ id: '7' })
  })

  it('resolves null for a missing customer', async () => {
    route({ '/customers/8': invalidIdResponse('woocommerce_rest_invalid_id') })
    await expect(getCustomer('8')).resolves.toBeNull()
  })

  it('resolves null without a request for a guest (0) or an email', async () => {
    await expect(getCustomer('0')).resolves.toBeNull()
    await expect(getCustomer('ada@example.com')).resolves.toBeNull()
    expect(mockFetch).not.toHaveBeenCalled()
  })

  it('throws for a body that is not a customer', async () => {
    route({ '/customers/7': jsonResponse(200, [customerRecord()]) })
    expect(((await rejectionOf(() => getCustomer('7'))) as Error).message).toContain(
      'customer is not an object',
    )
  })
})
