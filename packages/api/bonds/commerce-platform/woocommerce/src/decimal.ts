/**
 * Exact decimal-string arithmetic for money amounts (never floats).
 *
 * @module
 */

/** A decimal amount: `-?digits(.digits)?`. */
export const DECIMAL_FORMAT = /^(-?)(\d+)(?:\.(\d+))?$/

/** A decimal as an integer count of `10^-scale` units. */
interface Scaled {
  units: bigint
  scale: number
}

/**
 * Parses a decimal string.
 * @param value - A string matching {@link DECIMAL_FORMAT}.
 * @returns The scaled integer.
 * @throws {RangeError} When the value is not a decimal string.
 */
const parse = (value: string): Scaled => {
  const match = DECIMAL_FORMAT.exec(value)
  if (!match) throw new RangeError(`not a decimal amount: ${value.slice(0, 40)}`)
  const fraction = match[3] ?? ''
  return { units: BigInt(`${match[1]}${match[2]}${fraction}`), scale: fraction.length }
}

/**
 * Re-expresses a scaled integer at a larger scale.
 * @param value - The scaled integer.
 * @param scale - The target scale (≥ the value's own).
 * @returns The units at the target scale.
 */
const unitsAt = (value: Scaled, scale: number): bigint =>
  value.units * 10n ** BigInt(scale - value.scale)

/**
 * Formats a scaled integer as a decimal string.
 * @param units - The units.
 * @param scale - The scale.
 * @returns The decimal string (e.g. `'-0.05'`).
 */
const format = (units: bigint, scale: number): string => {
  const sign = units < 0n ? '-' : ''
  const digits = (units < 0n ? -units : units).toString().padStart(scale + 1, '0')
  return scale === 0
    ? `${sign}${digits}`
    : `${sign}${digits.slice(0, -scale)}.${digits.slice(-scale)}`
}

/**
 * Divides the sum of decimal amounts by a whole count, exactly when the count
 * divides evenly and otherwise rounded half away from zero at the inputs'
 * largest number of decimals.
 * @param amounts - The decimal strings to add (each matching {@link DECIMAL_FORMAT}).
 * @param count - A positive whole divisor.
 * @returns The quotient as a decimal string.
 * @throws {RangeError} When an amount is not a decimal string or `count` is not a positive whole number.
 */
export const divideSum = (amounts: string[], count: number): string => {
  if (!Number.isSafeInteger(count) || count < 1) {
    throw new RangeError(`divisor must be a positive whole number, got ${count}`)
  }
  const parsed = amounts.map(parse)
  const scale = Math.max(0, ...parsed.map((value) => value.scale))
  const total = parsed.reduce((sum, value) => sum + unitsAt(value, scale), 0n)
  const divisor = BigInt(count)
  let quotient = total / divisor
  const remainder = total % divisor
  const twice = (remainder < 0n ? -remainder : remainder) * 2n
  if (twice >= divisor) quotient += total < 0n ? -1n : 1n
  return format(quotient, scale)
}
