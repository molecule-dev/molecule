import { type Component, createEffect, createSignal, onCleanup } from 'solid-js'

import { useLocale } from '@molecule/app-solid'

import {
  formatRelativeTime,
  type FormatRelativeTimeOptions,
  type RelativeTimeStyle,
} from './formatRelativeTime.js'
import type { RelativeTimeProps } from './types.js'

/**
 * Live-updating relative time display ("5 minutes ago"). Re-computes on a
 * timer so the text stays accurate as the user leaves the page open.
 *
 * Without a `locale` prop the label formats in the app's active locale
 * (`useLocale()`), so a locale switch re-words it at once; an explicit
 * `locale` still wins.
 *
 * Pass `refreshMs={0}` for a one-shot render (cheaper in long lists; the
 * parent can provide a single ticker), or pass a fixed `now` timestamp to
 * format deterministically without starting a timer.
 *
 * This is the Solid counterpart of `@molecule/app-relative-time-react`: the
 * same props (React names) and the same DOM for the same input.
 *
 * @param props - Component props (see {@link RelativeTimeProps}).
 * @returns The rendered relative time.
 */
export const RelativeTime: Component<RelativeTimeProps> = (props) => {
  // Re-renders on a locale switch, so the label changes language at once.
  // An explicit `locale` prop still wins.
  const activeLocale = useLocale()
  // The clock the last tick (or prop change) observed: the text reads it, so a
  // tick re-computes the text at the current time.
  const [clock, setClock] = createSignal(Date.now())

  createEffect(() => {
    if (props.now !== undefined) return
    const refreshMs = props.refreshMs ?? 60_000
    setClock(Date.now())
    if (refreshMs <= 0) return
    const id = setInterval(() => setClock(Date.now()), refreshMs)
    onCleanup(() => clearInterval(id))
  })

  /**
   * Parses `props.date` into a `Date` for attribute/tooltip formatting.
   * @returns The parsed `Date` instance.
   */
  const parsedDate = (): Date => (props.date instanceof Date ? props.date : new Date(props.date))

  /**
   * The `<time>` element's `datetime` value.
   * @returns The ISO string React writes, or undefined for invalid dates.
   */
  const iso = (): string | undefined => {
    if (typeof props.date === 'string') return props.date
    const d = parsedDate()
    return Number.isFinite(d.getTime()) ? d.toISOString() : undefined
  }

  /**
   * The absolute-date tooltip, when a `titleLocale` is given.
   * @returns The formatted date, or undefined for no `title` attribute.
   */
  const title = (): string | undefined => {
    if (props.titleLocale === undefined) return undefined
    const d = parsedDate()
    if (!Number.isFinite(d.getTime())) return undefined
    return new Intl.DateTimeFormat(props.titleLocale, {
      dateStyle: 'full',
      timeStyle: 'short',
    }).format(d)
  }

  /**
   * Resolves `formatOptions` and `formatStyle` with `formatStyle` taking precedence.
   * @returns The 4th argument for `formatRelativeTime`.
   */
  const resolvedFormatOptions = (): RelativeTimeStyle | FormatRelativeTimeOptions | undefined =>
    props.formatOptions !== undefined
      ? props.formatStyle !== undefined
        ? { ...props.formatOptions, style: props.formatStyle }
        : props.formatOptions
      : props.formatStyle

  return (
    <time dateTime={iso()} title={title()} class={props.className}>
      {formatRelativeTime(
        props.date,
        props.now ?? clock(),
        props.locale ?? activeLocale(),
        resolvedFormatOptions(),
      )}
      {props.children}
    </time>
  )
}
