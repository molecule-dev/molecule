<!--
  HeroMetricTrendChip: the Svelte counterpart of
  `@molecule/app-hero-metric-card-react`'s `HeroMetricTrendChip` — a
  directional arrow (▲ / ▼) plus the caller-provided delta, with the arrow's
  `aria-label` localized through `t()`.
-->
<script lang="ts">
  import { useTranslation } from '@molecule/app-svelte'
  import { getClassMap } from '@molecule/app-ui'

  import type { HeroMetricTrendChipProps } from './types.js'

  let { trend, children, className }: HeroMetricTrendChipProps = $props()

  const { t } = useTranslation()

  const cm = $derived(getClassMap())
  const arrow = $derived(trend ? (trend.direction === 'up' ? '▲' : '▼') : undefined)
  const label = $derived(
    trend
      ? trend.direction === 'up'
        ? t('hero-metric-card.trend.up', {}, { defaultValue: 'Trending up' })
        : t('hero-metric-card.trend.down', {}, { defaultValue: 'Trending down' })
      : undefined,
  )
  const chipClass = $derived(
    cm.cn(
      cm.flex({ align: 'center', gap: 'xs' }),
      cm.textSize('sm'),
      cm.fontWeight('semibold'),
      className,
    ),
  )
</script>

<span class={chipClass}>
  {#if trend}
    <span aria-label={label} role="img">{arrow}</span>
    <span>{trend.delta}</span>
  {/if}
  {#if typeof children === 'function'}{@render children?.()}{:else if children !== undefined && children !== null}{children}{/if}
</span>
