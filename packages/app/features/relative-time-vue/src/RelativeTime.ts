/**
 * Vue live-updating relative time display: the counterpart of
 * `@molecule/app-relative-time-react`'s `RelativeTime`, with the same props
 * (React names) and the same DOM for the same input.
 *
 * @module
 */

import {
  defineComponent,
  h,
  onBeforeUnmount,
  type PropType,
  ref,
  type VNode,
  type VNodeChild,
  watch,
} from 'vue'

import { useLocale } from '@molecule/app-vue'

import {
  formatRelativeTime,
  type FormatRelativeTimeOptions,
  type RelativeTimeStyle,
} from './formatRelativeTime.js'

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
 * @param props - Component props (see {@link RelativeTimeProps}).
 * @returns The relative time component.
 */
export const RelativeTime = defineComponent({
  name: 'RelativeTime',
  props: {
    date: { type: [Date, String, Number] as PropType<Date | string | number>, required: true },
    /** Fixed reference "now" timestamp; when provided, disables the internal refresh timer. */
    now: [Date, Number] as PropType<Date | number>,
    /** Locale override; defaults to the app's active locale (`useLocale()`). */
    locale: String,
    /** Output width (`'long'`, `'short'`, `'narrow'`, or `'compact'`). */
    formatStyle: String as PropType<RelativeTimeStyle>,
    /** Additional formatting options passed to {@link formatRelativeTime}. */
    formatOptions: Object as PropType<FormatRelativeTimeOptions>,
    refreshMs: { type: Number, default: 60_000 },
    titleLocale: String,
    className: String,
    children: null,
  },
  setup(props, { slots }) {
    // Re-renders on a locale switch, so the label changes language at once.
    // An explicit `locale` prop still wins.
    const activeLocale = useLocale()
    // The clock the last tick (or prop change) observed: reading it in the
    // render function is what makes an interval tick re-render the text.
    const clock = ref(Date.now())
    let interval: ReturnType<typeof setInterval> | undefined

    /** Stops the running refresh interval, when one is running. */
    const stop = (): void => {
      if (interval !== undefined) clearInterval(interval)
      interval = undefined
    }

    watch(
      [() => props.now !== undefined, () => props.refreshMs] as const,
      ([hasFixedNow, refreshMs]) => {
        stop()
        if (hasFixedNow) return
        clock.value = Date.now()
        if (refreshMs <= 0) return
        interval = setInterval(() => {
          clock.value = Date.now()
        }, refreshMs)
      },
      { immediate: true },
    )

    onBeforeUnmount(stop)

    return (): VNode => {
      const { date, now, locale, formatStyle, formatOptions, titleLocale, className } = props
      const parsedDate = date instanceof Date ? date : new Date(date)
      const valid = Number.isFinite(parsedDate.getTime())
      const iso = typeof date === 'string' ? date : valid ? parsedDate.toISOString() : undefined
      const title =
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
      const formatted = formatRelativeTime(
        date,
        now ?? clock.value,
        locale ?? activeLocale.value,
        resolvedFormatOptions,
      )
      const defaultChildren: VNodeChild[] = slots.default
        ? slots.default()
        : props.children !== undefined && props.children !== null
          ? [props.children]
          : []
      return h(
        'time',
        { datetime: iso, title, class: className },
        defaultChildren.length > 0 ? [formatted, ...defaultChildren] : formatted,
      )
    }
  },
})
