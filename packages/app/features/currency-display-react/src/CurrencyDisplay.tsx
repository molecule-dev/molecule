import type { JSX, ReactNode } from 'react'

import { getClassMap } from '@molecule/app-ui'
import { Box, Text } from '@molecule/app-ui-react/elements'

import { formatCurrency, formatCurrencyCompact } from './formatCurrency.js'

/** Props for {@link CurrencyDisplay}. */
export interface CurrencyDisplayProps {
  /** Current amount in major units. */
  amount: number
  /** Optional original amount — rendered strikethrough to show a discount. */
  originalAmount?: number
  /** ISO 4217 currency code. */
  currency?: string
  /** Locale override. */
  locale?: string
  /** Display size. */
  size?: 'sm' | 'md' | 'lg' | 'xl'
  /** Compact notation (`$12.3K`) instead of full. */
  compact?: boolean
  /** Show a savings chip when `originalAmount > amount`. */
  showSavings?: boolean
  /** Custom savings label renderer. */
  savingsLabel?: (saved: number, pct: number) => string
  /** Extra classes. */
  className?: string
  /** Content rendered after the price inside the same line (e.g. a tax or shipping note). */
  children?: ReactNode
}

const SIZE_CLASS = {
  sm: 'sm',
  md: 'base',
  lg: 'xl',
  xl: '3xl',
} as const

/**
 * Display a monetary amount with optional original price (strikethrough)
 * and a "saved X%" chip. Uses `Intl.NumberFormat` under the hood.
 *
 * Use the `formatCurrency` / `formatCurrencyCompact` utilities directly
 * when you just need a string without rendering chrome.
 * @param props - Component props (see {@link CurrencyDisplayProps}).
 */
export function CurrencyDisplay({
  amount,
  originalAmount,
  currency = 'USD',
  locale,
  size = 'md',
  compact,
  showSavings = true,
  savingsLabel,
  className,
  children,
}: CurrencyDisplayProps): JSX.Element {
  const cm = getClassMap()
  const fmt = compact ? formatCurrencyCompact : formatCurrency
  const discounted =
    originalAmount !== undefined &&
    Number.isFinite(amount) &&
    Number.isFinite(originalAmount) &&
    originalAmount > amount
  const saved = discounted ? originalAmount - amount : 0
  const savedPct = discounted && originalAmount > 0 ? Math.round((saved / originalAmount) * 100) : 0
  return (
    <Box as="span" className={cm.cn(cm.flex({ align: 'baseline', gap: 'sm' }), className)}>
      <Text as="span" className={cm.cn(cm.textSize(SIZE_CLASS[size]), cm.fontWeight('bold'))}>
        {fmt(amount, currency, locale)}
      </Text>
      {discounted && (
        <>
          <Text
            as="span"
            className={cm.cn(cm.textSize('sm'))}
            webStyle={{ textDecoration: 'line-through' }}
          >
            {fmt(originalAmount!, currency, locale)}
          </Text>
          {showSavings && (
            <Text as="span" className={cm.cn(cm.textSize('xs'), cm.fontWeight('semibold'))}>
              {savingsLabel ? savingsLabel(saved, savedPct) : `−${savedPct}%`}
            </Text>
          )}
        </>
      )}
      {children}
    </Box>
  )
}
