<!--
  The consistent session-and-allowance rows for the context tooltip and
  modal: what the current conversation spent (prompt and output tokens, a
  live mark while the turn streams) and what remains of the project owner's
  AI allowance (the percent, its window, and when it resets).

  Svelte counterpart of `@molecule/app-ide-react`'s `ContextSessionUsage` (see
  the React file for the design notes): the same props (React names), the same
  DOM for the same input. Presentational — the totals arrive whole as props;
  the load-on-hover fetch is the `useContextSessionUsage` hook in `src/hooks`.

  Styling uses `getClassMap()` (`cm.*`); inline styles match React verbatim.
  All user-facing text goes through `t()`.
-->

<script lang="ts">
  import {
    allowanceRemainingTone,
    formatTokenTotal,
    totalPromptTokens,
  } from '@molecule/app-ide-panel-logic/panels'
  import { useTranslation } from '@molecule/app-svelte'
  import { getClassMap } from '@molecule/app-ui'

  import type { ContextSessionUsageProps } from '../hooks/useContextSessionUsage.js'

  let { data, loading, failed, layout = 'stack' }: ContextSessionUsageProps = $props()

  const { t, locale } = useTranslation()
  const cm = $derived(getClassMap())

  const available = $derived(data !== null && !failed)

  const remaining = $derived.by((): number | null => {
    const percent = data?.allowancePercent
    return typeof percent === 'number' && Number.isFinite(percent)
      ? Math.max(0, Math.min(100, 100 - percent))
      : null
  })

  const sessionLabel = $derived.by((): string => {
    void $locale
    return t('ide.chat.context.session', undefined, { defaultValue: 'Current session' })
  })

  const sessionTotal = $derived.by((): string => {
    void $locale
    if (data !== null && !failed) {
      return t(
        'ide.chat.context.sessionTotal',
        { tokens: formatTokenTotal(totalPromptTokens(data) + data.outputTokens) },
        { defaultValue: '{{tokens}} tokens' },
      )
    }
    return loading
      ? t('ide.chat.context.loading', undefined, { defaultValue: 'Loading…' })
      : t('ide.chat.context.unavailable', undefined, { defaultValue: 'Unavailable' })
  })

  const sessionDetail = $derived.by((): string => {
    void $locale
    if (data === null || failed) return ''
    const detail = t(
      'ide.chat.context.sessionDetail',
      {
        input: formatTokenTotal(totalPromptTokens(data)),
        output: formatTokenTotal(data.outputTokens),
      },
      { defaultValue: '{{input}} input (incl. cache) · {{output}} output' },
    )
    return data.streaming
      ? `${detail} · ${t('ide.chat.context.live', undefined, { defaultValue: 'Live' })}`
      : detail
  })

  const allowanceLabel = $derived.by((): string => {
    void $locale
    return t('ide.chat.context.allowance', undefined, { defaultValue: 'Overall AI allowance' })
  })

  const allowanceValue = $derived.by((): string => {
    void $locale
    const rest = remaining
    const percent = data?.allowancePercent
    if (!available) {
      return loading
        ? t('ide.chat.context.loading', undefined, { defaultValue: 'Loading…' })
        : t('ide.chat.context.unavailable', undefined, { defaultValue: 'Unavailable' })
    }
    if (rest !== null) {
      return t(
        'ide.chat.context.remainingPercent',
        { percent: rest },
        { defaultValue: '~{{percent}}% remaining' },
      )
    }
    return percent === null
      ? t('ide.chat.context.unmetered', undefined, { defaultValue: 'Unmetered' })
      : t('ide.chat.context.unavailable', undefined, { defaultValue: 'Unavailable' })
  })

  const allowanceNote = $derived.by((): string => {
    void $locale
    let note = ''
    if (failed) {
      note += t('ide.chat.context.usageError', undefined, {
        defaultValue: 'Usage could not be refreshed. Open details to retry.',
      })
    } else if (available) {
      note += t('ide.chat.context.ownerAllowance', undefined, {
        defaultValue: 'Shared across the project owner’s projects.',
      })
    }
    if (available && data?.allowanceWindow) {
      note += ' '
      note +=
        data.allowanceWindow === 'billing-period'
          ? t('ide.chat.context.monthly', undefined, { defaultValue: 'Monthly allowance.' })
          : t('ide.chat.context.daily', undefined, { defaultValue: 'Daily allowance.' })
    }
    if (
      available &&
      remaining !== null &&
      typeof data?.allowanceResetAt === 'number' &&
      Number.isFinite(data.allowanceResetAt)
    ) {
      note += ' '
      note += t(
        'ide.chat.context.resets',
        {
          at: new Date(data.allowanceResetAt).toLocaleString(undefined, {
            month: 'short',
            day: 'numeric',
            hour: '2-digit',
            minute: '2-digit',
          }),
        },
        { defaultValue: 'Resets {{at}}.' },
      )
    }
    return note
  })

  const remainingLow = $derived(available && remaining !== null && remaining <= 10)
</script>

<div
  class={layout === 'grid' ? undefined : cm.flex({ direction: 'col', gap: 'sm' })}
  style={layout === 'grid'
    ? 'display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: 12px'
    : undefined}
  aria-live="polite"
>
  <div style="display: flex; flex-direction: column; gap: 2px">
    <div class={cm.flex({ justify: 'between', gap: 'md', align: 'baseline' })}>
      <span class={cm.cn(cm.textMuted, cm.textSize('xs'))}>{sessionLabel}</span>
      <strong
        class={cm.textSize('xs')}
        style="font-variant-numeric: tabular-nums; font-weight: 600"
      >
        {sessionTotal}
      </strong>
    </div>
    {#if available}
      <div
        class={cm.cn(cm.textMuted, cm.textSize('xs'))}
        style="opacity: 0.85; font-variant-numeric: tabular-nums"
      >
        {sessionDetail}
      </div>
    {/if}
  </div>
  <div style="display: flex; flex-direction: column; gap: 4px">
    <div class={cm.flex({ justify: 'between', gap: 'md', align: 'baseline' })}>
      <span class={cm.cn(cm.textMuted, cm.textSize('xs'))}>{allowanceLabel}</span>
      <strong
        class={cm.cn(cm.textSize('xs'), remainingLow ? cm.textError : undefined)}
        style="font-variant-numeric: tabular-nums; font-weight: 600"
      >
        {allowanceValue}
      </strong>
    </div>
    {#if available && remaining !== null}
      <div
        aria-hidden="true"
        style="height: 4px; border-radius: 9999px; overflow: hidden; background: rgba(128, 128, 128, 0.16)"
      >
        <div
          class={cm.progressColor(allowanceRemainingTone(remaining))}
          style={`width: ${remaining}%; height: 100%; border-radius: 9999px; transition: width 200ms ease`}
        ></div>
      </div>
    {/if}
    <div class={cm.cn(cm.textMuted, cm.textSize('xs'))} style="opacity: 0.85; line-height: 1.4">
      {allowanceNote}
    </div>
  </div>
</div>
