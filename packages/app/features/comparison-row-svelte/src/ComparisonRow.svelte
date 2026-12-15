<!--
  ComparisonRow: the Svelte counterpart of `@molecule/app-comparison-row-react`'s
  `ComparisonRow` — period-over-period stat comparison row: current value,
  optional previous value, and a coloured delta% chip. Same props (React
  names), same DOM for the same input; the delta's tone class and the layout
  and type classes come from the ClassMap bond.
-->
<script lang="ts">
  import { PresentWhileContent } from '@molecule/app-svelte'
  import { getClassMap } from '@molecule/app-ui'

  import type { ComparisonRowProps } from './types.js'

  let {
    label,
    current,
    previous,
    deltaPct,
    formatDelta,
    periodLabel,
    children,
    className,
  }: ComparisonRowProps = $props()

  const cm = $derived(getClassMap())
  const hasDelta = $derived(deltaPct !== undefined && Number.isFinite(deltaPct))
  const hasLeft = $derived(label !== undefined || Boolean(periodLabel))
  const hasRight = $derived(current !== undefined || previous !== undefined || hasDelta)
  const arrow = $derived(
    !hasDelta || deltaPct === undefined ? '' : deltaPct > 0 ? '▲' : deltaPct < 0 ? '▼' : '–',
  )
  // The delta's tone class: the theme's success green for a rise, its error
  // red for a fall, its secondary grey for no change.
  const deltaToneClass = $derived(
    !hasDelta || deltaPct === undefined
      ? ''
      : cm.textTone(deltaPct > 0 ? 'success' : deltaPct < 0 ? 'error' : 'secondary'),
  )
  const pct = $derived(!hasDelta || deltaPct === undefined ? '' : Math.abs(deltaPct).toFixed(1))
</script>

<div class={cm.cn(cm.flex({ align: 'baseline', justify: 'between', gap: 'md' }), className)}>
  {#if hasLeft}
    <PresentWhileContent tag="div" class={cm.stack(0)}>
      {#if label !== undefined}
        <PresentWhileContent tag="span" class={cm.cn(cm.textSize('xs'), cm.fontWeight('semibold'))}>
          {#if typeof label === 'function'}{@render label?.()}{:else}{label}{/if}
        </PresentWhileContent>
      {/if}
      {#if periodLabel}
        <PresentWhileContent tag="span" class={cm.textSize('xs')}>
          {#if typeof periodLabel === 'function'}{@render periodLabel?.()}{:else}{periodLabel}{/if}
        </PresentWhileContent>
      {/if}
    </PresentWhileContent>
  {/if}
  {#if hasRight}
    <PresentWhileContent tag="div" class={cm.flex({ align: 'baseline', gap: 'sm' })}>
      {#if current !== undefined}
        <PresentWhileContent tag="span" class={cm.cn(cm.textSize('lg'), cm.fontWeight('bold'))}>
          {#if typeof current === 'function'}{@render current?.()}{:else}{current}{/if}
        </PresentWhileContent>
      {/if}
      {#if previous !== undefined}
        <PresentWhileContent
          tag="span"
          class={cm.cn(cm.textSize('xs'))}
          style="text-decoration: line-through; opacity: 0.6"
        >
          {#if typeof previous === 'function'}{@render previous?.()}{:else}{previous}{/if}
        </PresentWhileContent>
      {/if}
      {#if hasDelta && deltaPct !== undefined}
        <span class={cm.cn(cm.textSize('xs'), cm.fontWeight('semibold'), deltaToneClass)}>
          {#if formatDelta}{@render formatDelta?.(deltaPct)}{:else}{arrow} {pct}%{/if}
        </span>
      {/if}
    </PresentWhileContent>
  {/if}
  {#if typeof children === 'function'}{@render children?.()}{:else if children !== undefined && children !== null}{children}{/if}
</div>
