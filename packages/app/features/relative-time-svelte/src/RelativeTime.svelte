<script lang="ts">
  import { useLocale } from '@molecule/app-svelte'

  import { formatRelativeTime } from './formatRelativeTime.js'
  import type { RelativeTimeProps } from './types.js'

  let {
    date,
    now,
    locale,
    formatStyle,
    formatOptions,
    refreshMs = 60_000,
    titleLocale,
    className,
    children,
  }: RelativeTimeProps = $props()

  // Re-renders on a locale switch, so the label changes language at once. An
  // explicit `locale` prop still wins.
  const activeLocale = useLocale()

  // The clock the last tick (or prop change) observed: the text reads it, so a
  // tick re-computes the text at the current time.
  let clock = $state(Date.now())

  $effect(() => {
    if (now !== undefined) return
    clock = Date.now()
    if (refreshMs <= 0) return
    const id = setInterval(() => {
      clock = Date.now()
    }, refreshMs)
    return () => clearInterval(id)
  })

  const parsedDate = $derived(date instanceof Date ? date : new Date(date))
  const valid = $derived(Number.isFinite(parsedDate.getTime()))
  const iso = $derived(
    typeof date === 'string' ? date : valid ? parsedDate.toISOString() : undefined,
  )
  const title = $derived(
    titleLocale !== undefined && valid
      ? new Intl.DateTimeFormat(titleLocale, { dateStyle: 'full', timeStyle: 'short' }).format(
          parsedDate,
        )
      : undefined,
  )
  const resolvedFormatOptions = $derived(
    formatOptions !== undefined
      ? formatStyle !== undefined
        ? { ...formatOptions, style: formatStyle }
        : formatOptions
      : formatStyle,
  )
  const text = $derived(
    formatRelativeTime(date, now ?? clock, locale ?? $activeLocale, resolvedFormatOptions),
  )
</script>

<time datetime={iso} {title} class={className}
  >{text}{#if typeof children === 'function'}{@render children?.()}{:else if children !== undefined && children !== null}{children}{/if}</time
>
