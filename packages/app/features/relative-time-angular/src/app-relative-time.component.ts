/**
 * RelativeTime component (React parity).
 *
 * @module
 */

import {
  Component,
  type OnChanges,
  type OnDestroy,
  type OnInit,
  signal,
  type SimpleChanges,
} from '@angular/core'

import { useLocale } from '@molecule/app-angular'

import { formatRelativeTime, type RelativeTimeStyle } from './formatRelativeTime.js'
import type { RelativeTimeProps } from './types.js'

/**
 * RelativeTime component.
 *
 * Live-updating relative time display ("5 minutes ago") that re-computes on a
 * timer. Without a `locale` input the label formats in the app's active locale
 * (`useLocale()`), so a locale switch re-words it at once; an explicit
 * `locale` still wins. The host IS the `<time>` element
 * (`time[mol-relative-time]`), matching React's root exactly.
 */
@Component({
  selector: 'time[mol-relative-time]',
  standalone: true,
  inputs: ['date', 'locale', 'formatStyle', 'refreshMs', 'titleLocale', 'className'],
  host: {
    '[attr.datetime]': 'iso()',
    '[attr.title]': 'title()',
    '[class]': 'className ?? null',
  },
  template: '{{ text() }}',
})
export class RelativeTime implements RelativeTimeProps, OnChanges, OnInit, OnDestroy {
  /** ISO string, Date, or epoch ms. */
  date!: Date | string | number
  /**
   * Locale override. Defaults to the app's active locale (`useLocale()`), so the
   * label follows a locale switch; an explicit `locale` still wins.
   */
  locale?: string
  /** Output width (`'long'`, `'short'`, `'narrow'`, or `'compact'` e.g. `"5m ago"`). Defaults to `'long'`. */
  formatStyle?: RelativeTimeStyle
  /** Auto-refresh interval (ms). Defaults to 60_000 (1 min). Set 0 to disable. */
  refreshMs?: number
  /** When provided, renders the absolute date in a `title` attribute for hover tooltip. */
  titleLocale?: string
  /** Extra classes (applies to the surrounding `<time>` element). */
  className?: string

  /** The app's active locale — re-renders on a locale switch; an explicit `locale` input still wins. */
  private readonly language = useLocale()

  /** The clock the last tick (or input change) observed. */
  private readonly clock = signal(Date.now())

  /** The running refresh interval, when one is running. */
  private interval: ReturnType<typeof setInterval> | undefined

  /**
   * The `<time>` element's `datetime` value.
   * @returns The ISO string React writes, or undefined for invalid dates.
   */
  iso(): string | undefined {
    if (typeof this.date === 'string') return this.date
    const d = this.date instanceof Date ? this.date : new Date(this.date)
    return Number.isFinite(d.getTime()) ? d.toISOString() : undefined
  }

  /**
   * The absolute-date tooltip, when a `titleLocale` is given.
   * @returns The formatted date, or undefined for no `title` attribute.
   */
  title(): string | undefined {
    if (this.titleLocale === undefined) return undefined
    const d = this.date instanceof Date ? this.date : new Date(this.date)
    if (!Number.isFinite(d.getTime())) return undefined
    return new Intl.DateTimeFormat(this.titleLocale, {
      dateStyle: 'full',
      timeStyle: 'short',
    }).format(d)
  }

  /**
   * The rendered relative text. It formats against the clock signal's
   * committed value — the same "now" React keeps in state — so a tick re-reads
   * the time while an unrelated re-render (or locale switch) keeps the value
   * the last tick observed; the locale signal re-words the label at once.
   * @returns The relative time string.
   */
  text(): string {
    return formatRelativeTime(
      this.date,
      this.clock(),
      this.locale ?? this.language(),
      this.formatStyle,
    )
  }

  /**
   * Starts the refresh timer for the initial `refreshMs`.
   */
  ngOnInit(): void {
    this.restart()
  }

  /**
   * Restarts the refresh timer when `refreshMs` changes (React re-runs its
   * effect on the same prop).
   *
   * @param changes - The changed inputs.
   */
  ngOnChanges(changes: SimpleChanges): void {
    if (changes['refreshMs']) this.restart()
  }

  /**
   * Stops the refresh timer.
   */
  ngOnDestroy(): void {
    this.stop()
  }

  /**
   * Re-reads the clock and re-creates the refresh interval from `refreshMs`.
   */
  private restart(): void {
    this.stop()
    this.clock.set(Date.now())
    const refreshMs = this.refreshMs ?? 60_000
    if (refreshMs <= 0) return
    this.interval = setInterval(() => {
      this.clock.set(Date.now())
    }, refreshMs)
  }

  /**
   * Stops the running refresh interval, when one is running.
   */
  private stop(): void {
    if (this.interval !== undefined) clearInterval(this.interval)
    this.interval = undefined
  }
}
