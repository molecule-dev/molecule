/**
 * Solid currency display and formatting utilities.
 *
 * Exports:
 * - `formatCurrency(amount, currency?, locale?)` — plain string via `Intl.NumberFormat`.
 * - `formatCurrencyCompact(amount, currency?, locale?)` — compact notation (`$12.3K`).
 * - `CurrencyDisplay` — rendered amount with optional strikethrough original price + savings chip.
 *
 * @example
 * ```tsx
 * import { CurrencyDisplay, formatCurrency } from '@molecule/app-currency-display-solid'
 *
 * const label = formatCurrency(1234.56, 'EUR', 'de-DE')
 *
 * export function Example() {
 *   return (
 *     <>
 *       <CurrencyDisplay amount={49.99} currency="USD" size="lg" />
 *       <CurrencyDisplay amount={29.99} originalAmount={49.99} currency="USD" showSavings />
 *       <CurrencyDisplay amount={29990} currency="USD" compact size="xl" />
 *       <span>{label}</span>
 *     </>
 *   )
 * }
 * ```
 *
 * @remarks
 * Amounts are in MAJOR units (dollars, not cents) — divide stored cents by
 * 100 first. `showSavings` defaults to true, so a savings chip appears
 * whenever `originalAmount > amount`; pass `showSavings={false}` for plain
 * was/now price display. Formatting is `Intl.NumberFormat` (locale-aware,
 * no i18n keys needed); `savingsLabel(saved, pct)` lets you localize the
 * chip text.
 *
 * @module
 */

export * from './CurrencyDisplay.jsx'
export * from './formatCurrency.js'
export * from './types.js'
