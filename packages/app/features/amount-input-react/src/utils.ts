/**
 * Formats a numeric amount as currency via `Intl.NumberFormat`.
 * (Duplicated from `@molecule/app-currency-display-react` so this package
 * stays standalone — or wire the peer dep if you prefer.)
 *
 * @module
 */

/**
 * Formats a numeric amount as a localized currency string.
 * @param amount
 * @param currency
 * @param locale
 */
export function formatCurrency(amount: number, currency: string = 'USD', locale?: string): string {
  if (!Number.isFinite(amount)) return ''
  return new Intl.NumberFormat(locale, { style: 'currency', currency }).format(amount)
}
