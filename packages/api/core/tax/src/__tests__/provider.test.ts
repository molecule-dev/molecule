/**
 * Tests for the sales tax bond accessors, against the real `@molecule/api-bond` registry.
 *
 * @module
 */

import { beforeEach, describe, expect, it, vi } from 'vitest'

import { get as bondGet, unbond } from '@molecule/api-bond'

import * as tax from '../index.js'
import {
  BOND_TYPE,
  calculateTax,
  getProvider,
  getTaxRate,
  hasProvider,
  requireProvider,
  setProvider,
} from '../provider.js'
import type {
  TaxCalculationInput,
  TaxCalculationResult,
  TaxProvider,
  TaxRateResult,
} from '../types.js'

const RESULT: TaxCalculationResult = {
  orderTotalAmount: 16.5,
  taxableAmount: 15,
  amountToCollect: 1.35,
  rate: 0.09,
  hasNexus: true,
  freightTaxable: false,
  taxSource: 'destination',
}

const RATE: TaxRateResult = { country: 'US', state: 'CA', zip: '90404', combinedRate: 0.1025 }

const INPUT: TaxCalculationInput = {
  to: { country: 'US', state: 'CA', zip: '90002' },
  shipping: 1.5,
  lineItems: [{ quantity: 1, unitPrice: 15 }],
}

/**
 * Builds a provider answering `RESULT` and `RATE`.
 * @param overrides - Members to replace.
 * @returns The mock provider.
 */
const createMockProvider = (overrides: Partial<TaxProvider> = {}): TaxProvider => ({
  name: 'mock',
  calculateTax: vi.fn<TaxProvider['calculateTax']>(async () => RESULT),
  getRate: vi.fn<TaxProvider['getRate']>(async () => RATE),
  ...overrides,
})

describe('@molecule/api-tax provider accessors', () => {
  beforeEach(() => {
    unbond(BOND_TYPE)
  })

  it("registers providers under the 'tax' bond type", () => {
    expect(BOND_TYPE).toBe('tax')
    const provider = createMockProvider()
    setProvider(provider)
    expect(bondGet(BOND_TYPE)).toBe(provider)
  })

  it('re-exports the accessors and checks from the package entry point', () => {
    expect(tax.setProvider).toBe(setProvider)
    expect(tax.calculateTax).toBe(calculateTax)
    expect(tax.getTaxRate).toBe(getTaxRate)
    expect(typeof tax.assertTaxCalculationInput).toBe('function')
    expect(typeof tax.assertTaxRateAddress).toBe('function')
  })

  it('reports no provider until one is bonded', () => {
    expect(hasProvider()).toBe(false)
    expect(getProvider()).toBeUndefined()
    expect(() => requireProvider()).toThrow()

    const provider = createMockProvider()
    setProvider(provider)

    expect(hasProvider()).toBe(true)
    expect(getProvider()).toBe(provider)
    expect(requireProvider()).toBe(provider)
  })

  it('calculateTax() rejects when no provider is bonded', async () => {
    await expect(calculateTax(INPUT)).rejects.toThrow()
  })

  it('getTaxRate() rejects when no provider is bonded', async () => {
    await expect(getTaxRate({ zip: '90404', country: 'US' })).rejects.toThrow()
  })

  it('calculateTax() delegates a valid input to the bonded provider', async () => {
    const provider = createMockProvider()
    setProvider(provider)

    await expect(calculateTax(INPUT)).resolves.toEqual(RESULT)
    expect(provider.calculateTax).toHaveBeenCalledTimes(1)
    expect(provider.calculateTax).toHaveBeenCalledWith(INPUT)
  })

  it('getTaxRate() delegates a valid address to the bonded provider', async () => {
    const provider = createMockProvider()
    setProvider(provider)
    const address = { zip: '90404', country: 'US', state: 'CA', city: 'Santa Monica' }

    await expect(getTaxRate(address)).resolves.toEqual(RATE)
    expect(provider.getRate).toHaveBeenCalledWith(address)
  })

  it('calculateTax() rejects an invalid input without calling the provider', async () => {
    const provider = createMockProvider()
    setProvider(provider)

    await expect(
      calculateTax({ ...INPUT, lineItems: [{ quantity: 1, unitPrice: Number.NaN }] }),
    ).rejects.toThrow(/lineItems\[0\]\.unitPrice must be a finite number/)
    expect(provider.calculateTax).not.toHaveBeenCalled()
  })

  it('getTaxRate() rejects an address without a zip without calling the provider', async () => {
    const provider = createMockProvider()
    setProvider(provider)

    await expect(getTaxRate({ country: 'US', state: 'CA' })).rejects.toThrow(
      /address\.zip must be a non-empty postal code/,
    )
    expect(provider.getRate).not.toHaveBeenCalled()
  })

  it('passes a provider rejection through unchanged', async () => {
    const failure = new Error('vendor down')
    setProvider(
      createMockProvider({
        calculateTax: vi.fn<TaxProvider['calculateTax']>(async () => {
          throw failure
        }),
      }),
    )

    await expect(calculateTax(INPUT)).rejects.toBe(failure)
  })
})
