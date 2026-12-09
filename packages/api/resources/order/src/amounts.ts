/** Largest amount, in cents, supported by the order tables' NUMERIC(12, 2) columns. */
export const MAX_ORDER_CENTS = 999_999_999_999

/** Validate a major-unit amount and round half a cent up before doing arithmetic. */
export function orderCents(value: unknown): number | undefined {
  if (
    typeof value !== 'number' ||
    !Number.isFinite(value) ||
    value < 0 ||
    value > MAX_ORDER_CENTS / 100
  ) {
    return undefined
  }
  const [coefficient, exponent = '0'] = String(value).split('e')
  return Math.round(Number(`${coefficient}e${Number(exponent) + 2}`))
}
