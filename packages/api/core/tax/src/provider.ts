/**
 * Sales tax bond accessor and convenience functions.
 *
 * Bond packages (e.g. `@molecule/api-tax-taxjar`) export a `provider`; the
 * application bonds it with `setProvider()` at startup and calls
 * `calculateTax()` / `getTaxRate()`.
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
  TaxCalculationInput,
  TaxCalculationResult,
  TaxProvider,
  TaxRateAddress,
  TaxRateResult,
} from './types.js'
import { assertTaxCalculationInput, assertTaxRateAddress } from './validation.js'

/** The bond category sales tax providers are registered under. */
export const BOND_TYPE = 'tax'
expectBond(BOND_TYPE)

/**
 * Registers a sales tax provider as the active singleton. Called once during
 * application startup with a bond package's `provider`.
 *
 * @param provider - The sales tax provider implementation to bond.
 */
export const setProvider = (provider: TaxProvider): void => {
  bond(BOND_TYPE, provider)
}

/**
 * Retrieves the bonded sales tax provider, or `undefined` when none is bonded.
 * Use `requireProvider()` (or `calculateTax()`) on paths that must calculate.
 *
 * @returns The bonded provider, or `undefined`.
 */
export const getProvider = (): TaxProvider | undefined => {
  return bondGet<TaxProvider>(BOND_TYPE)
}

/**
 * Checks whether a sales tax provider is currently bonded.
 *
 * @returns `true` if a provider is bonded.
 */
export const hasProvider = (): boolean => {
  return isBonded(BOND_TYPE)
}

/**
 * Retrieves the bonded sales tax provider, throwing if none is bonded.
 *
 * @returns The bonded provider.
 * @throws {Error} If no sales tax provider has been bonded.
 */
export const requireProvider = (): TaxProvider => {
  return bondRequire<TaxProvider>(BOND_TYPE)
}

/**
 * Calculates the tax to collect on an order with the bonded provider.
 *
 * The input is checked first (`assertTaxCalculationInput()`), so a malformed
 * order rejects with the exact field before any vendor request.
 *
 * @param input - Origin, destination, amounts (major currency unit) and lines of the order.
 * @returns The tax to collect (`amountToCollect`) and how it was derived.
 * @throws {Error} If no sales tax provider has been bonded, or the provider failed.
 * @throws {TypeError} When a field of `input` is missing, misnamed or of the wrong type.
 * @throws {RangeError} When a number in `input` is out of range.
 */
export const calculateTax = async (input: TaxCalculationInput): Promise<TaxCalculationResult> => {
  const provider = requireProvider()
  assertTaxCalculationInput(input)
  return provider.calculateTax(input)
}

/**
 * Looks up the sales tax rate for a postal code with the bonded provider.
 *
 * The address is checked first (`assertTaxRateAddress()`): `zip` and a
 * two-letter `country` are required.
 *
 * @param address - The postal code and country (plus state / city to disambiguate).
 * @returns The combined rate and, where known, each jurisdiction's part.
 * @throws {Error} If no sales tax provider has been bonded, or the provider failed.
 * @throws {TypeError} When a field of `address` is missing, misnamed or of the wrong type.
 */
export const getTaxRate = async (address: TaxRateAddress): Promise<TaxRateResult> => {
  const provider = requireProvider()
  assertTaxRateAddress(address)
  return provider.getRate(address)
}
