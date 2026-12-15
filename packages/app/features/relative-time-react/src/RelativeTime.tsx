import type React from 'react'
import { type ReactNode, useEffect, useState } from 'react'

import { useLocale } from '@molecule/app-react'
import { Text } from '@molecule/app-ui-react/elements'

import {
  formatRelativeTime,
  type FormatRelativeTimeOptions,
  type RelativeTimeStyle,
} from './formatRelativeTime.js'

/** Props accepted by the {@link RelativeTime} component. */
export interface RelativeTimeProps {
  /** ISO string, Date, or epoch ms. */
  date: Date | string | number
  /**
   * Optional fixed reference "now" timestamp (`Date` or epoch ms). When
   * provided, formats against this timestamp and does not start an internal
   * refresh interval timer.
   */
  now?: Date | number
  /**
   * Locale override. Defaults to the app's active locale (`useLocale()`), so the
   * label follows a locale switch; an explicit `locale` still wins.
   */
  locale?: string
  /** Output width (`'long'`, `'short'`, `'narrow'`, or `'compact'` e.g. `"5m ago"`). Defaults to `'long'`. */
  formatStyle?: RelativeTimeStyle
  /**
   * Additional formatting options passed to {@link formatRelativeTime}
   * (`style`, `numeric`, `justNowBelowMs`, `invalidFallback`). When both
   * `formatStyle` and `formatOptions.style` are set, `formatStyle` takes precedence.
   */
  formatOptions?: FormatRelativeTimeOptions
  /** Auto-refresh interval (ms). Defaults to 60_000 (1 min). Set 0 to disable. Ignored when `now` is provided. */
  refreshMs?: number
  /** When provided, renders the absolute date in a `title` attribute for hover tooltip. */
  titleLocale?: string
  /** Extra classes (applies to the surrounding `<time>` element). */
  className?: string
  /** Optional custom content rendered inside the `<time>` element after the formatted label. */
  children?: ReactNode
}

/**
 * Live-updating relative time display ("5 minutes ago"). Re-computes on
 * a timer so the text stays accurate as the user leaves the page open.
 *
 * Without a `locale` prop the label formats in the app's active locale
 * (`useLocale()`), so a locale switch re-words it at once; an explicit
 * `locale` still wins.
 *
 * Pass `refreshMs={0}` for a one-shot render (cheaper in long lists), or pass
 * a fixed `now` timestamp to format deterministically without starting a timer.
 * When `refreshMs={0}` and `now` is omitted, the clock is taken once at mount
 * and only the component's own interval advances it, so a parent that
 * re-renders the label does not refresh it — give the element a `key` that
 * changes on the parent's tick if every row must share one clock (or pass the
 * shared timestamp via `now`).
 * @param props - Component props (see {@link RelativeTimeProps}).
 */
export function RelativeTime({
  date,
  now: fixedNow,
  locale,
  formatStyle,
  formatOptions,
  refreshMs = 60_000,
  titleLocale,
  className,
  children,
}: RelativeTimeProps): React.JSX.Element {
  // Re-renders on a locale switch, so the label changes language at once.
  const activeLocale = useLocale()
  // "Now" is state, not a render-time `Date.now()`: the interval below advances
  // it, and a render (a locale switch, a parent update) keeps the committed
  // clock. It is taken once per mount and refreshed on the caller's interval.
  // When a fixed `now` prop is supplied, no interval is started.
  const [clock, setClock] = useState(() => Date.now())
  const hasFixedNow = fixedNow !== undefined
  useEffect(() => {
    if (hasFixedNow || refreshMs <= 0) return
    const id = setInterval(() => setClock(Date.now()), refreshMs)
    return () => clearInterval(id)
  }, [hasFixedNow, refreshMs])
  const parsedDate = date instanceof Date ? date : new Date(date)
  const valid = Number.isFinite(parsedDate.getTime())
  const iso = typeof date === 'string' ? date : valid ? parsedDate.toISOString() : undefined
  const titleFmt =
    titleLocale !== undefined && valid
      ? new Intl.DateTimeFormat(titleLocale, { dateStyle: 'full', timeStyle: 'short' }).format(
          parsedDate,
        )
      : undefined
  const resolvedFormatOptions: RelativeTimeStyle | FormatRelativeTimeOptions | undefined =
    formatOptions !== undefined
      ? formatStyle !== undefined
        ? { ...formatOptions, style: formatStyle }
        : formatOptions
      : formatStyle
  return (
    <Text as="time" dateTime={iso} title={titleFmt} className={className}>
      {formatRelativeTime(date, fixedNow ?? clock, locale ?? activeLocale, resolvedFormatOptions)}
      {children}
    </Text>
  )
}
