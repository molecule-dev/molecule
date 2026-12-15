<!--
  HeroMetricCard: the Svelte counterpart of
  `@molecule/app-hero-metric-card-react`'s `HeroMetricCard` — top-of-dashboard
  hero metric card. Same props (React names), same ClassMap tokens, same DOM
  for the same input. Node-valued props (`title`, `value`, `unit`, `subtitle`,
  `progressRing`, `icon`) are snippets, or plain strings.
-->
<script lang="ts">
  import {
    contentNodes,
    ContentOrElse,
    PresentWhileContent,
    useTranslation,
  } from '@molecule/app-svelte'
  import type { UIClassMap } from '@molecule/app-ui'
  import { getClassMap } from '@molecule/app-ui'
  import { Card } from '@molecule/app-ui-svelte'

  import HeroMetricTrendChip from './HeroMetricTrendChip.svelte'
  import type { HeroMetricAccent, HeroMetricCardProps, HeroMetricSemanticAccent } from './types.js'

  /**
   * Maps a semantic hero accent to a real ClassMap color variant. The theme
   * exposes no `danger`/`neutral` color token, so those names are translated
   * to the tokens that DO exist (`danger → error`, `neutral → secondary`).
   */
  const ACCENT_COLOR_VARIANT: Record<
    HeroMetricSemanticAccent,
    'error' | 'secondary' | 'primary' | 'success' | 'warning' | 'info'
  > = {
    primary: 'primary',
    success: 'success',
    warning: 'warning',
    danger: 'error',
    info: 'info',
    neutral: 'secondary',
  }

  /**
   * Resolves the top-edge accent bar's color: a semantic accent routes through
   * `cm.progressColor()`; any other string is a one-off CSS color.
   *
   * @param cm - The active ClassMap resolver.
   * @param accent - The accent token or raw color string.
   * @returns A ClassMap color class and/or an inline background color.
   */
  const resolveAccentBar = (
    cm: UIClassMap,
    accent: HeroMetricAccent,
  ): { className?: string; backgroundColor?: string } => {
    const variant = ACCENT_COLOR_VARIANT[accent as HeroMetricSemanticAccent]
    if (variant) return { className: cm.progressColor(variant) }
    return { backgroundColor: accent }
  }

  let {
    title,
    value,
    unit,
    trend,
    subtitle,
    progressRing,
    icon,
    accent,
    onClick,
    loading = false,
    children,
    className,
    dataMolId,
  }: HeroMetricCardProps = $props()

  const { t } = useTranslation()

  const cm = $derived(getClassMap())
  const accentBar = $derived(accent ? resolveAccentBar(cm, accent) : undefined)
  const clickable = $derived(typeof onClick === 'function')
  const rightSlot = $derived(progressRing ?? icon)
  const hasUnit = $derived(unit !== undefined && unit !== null)
  let childrenPresent = $state<boolean>()
  const hasChildren = $derived(
    typeof children === 'function'
      ? childrenPresent !== false
      : children !== undefined && children !== null && children !== '',
  )
  const hasLegacy = $derived(
    title !== undefined ||
      value !== undefined ||
      hasUnit ||
      trend !== undefined ||
      Boolean(subtitle) ||
      Boolean(rightSlot) ||
      Boolean(loading),
  )
  const showLegacy = $derived(hasLegacy || !hasChildren)
  const loadingLabel = $derived(
    t('hero-metric-card.loading', {}, { defaultValue: 'Loading metric…' }),
  )
  const cardStyle = $derived(accentBar ? { overflow: 'hidden' } : undefined)
  const accentStyle = $derived(
    `display: block; height: 4px${
      accentBar?.backgroundColor ? `; background-color: ${accentBar.backgroundColor}` : ''
    }`,
  )

  // React's `slot(progressRing) ?? icon`: a progress-ring snippet that renders nothing (an empty
  // list) falls back to the icon, like an omitted one. A snippet's `{#each}` over no rows changes
  // the DOM without changing the prop, so presence is read from the rendered slot; the icon (the
  // ring's fallback) is this component's own content, tracked by its node count.
  let rightEl = $state<HTMLDivElement | null>(null)
  let ringRenders = $state(true)
  // The icon's node count while it stands in for the empty ring; a ring refill adds nodes before
  // it. Kept across effect re-runs so a prop update does not forget the baseline.
  let iconCount: number | null = null
  $effect(() => {
    const element = rightEl
    void progressRing
    if (!element) return
    const count = (): number =>
      contentNodes(element).filter(
        (node) => node.nodeType === 1 || (node.textContent ?? '').trim() !== '',
      ).length
    const sync = (): void => {
      if (!progressRing) {
        if (ringRenders) ringRenders = false
        iconCount = null
        return
      }
      if (ringRenders) {
        if (count() > 0) return
        ringRenders = false
        iconCount = null
        return
      }
      // The icon shows; the ring, rendered before it, would add nodes on a refill.
      const now = count()
      if (iconCount === null) iconCount = now
      else if (now !== iconCount) {
        ringRenders = true
        iconCount = null
      }
    }
    sync()
    const observer = new MutationObserver(sync)
    observer.observe(element, { childList: true, characterData: true, subtree: true })
    return () => observer.disconnect()
  })
</script>

<Card
  className={cm.cn(className)}
  padding="none"
  style={cardStyle}
  interactive={clickable}
  {onClick}
  data-mol-id={dataMolId}
>
  {#if accentBar}
    <span aria-hidden="true" class={cm.cn(accentBar.className)} style={accentStyle}></span>
  {/if}
  <div class={cm.cardPadding('md')}>
    <div
      class={cm.flex({ justify: 'between', align: 'center', gap: 'md' })}
      aria-busy={loading || undefined}
    >
      {#if showLegacy}
        <div class={cm.stack(2)}>
          <span
            class={cm.cn(
              cm.textSize('xs'),
              cm.fontWeight('bold'),
              cm.uppercase,
              cm.trackingWide,
              cm.textMuted,
            )}
          >
            {#if typeof title === 'function'}{@render title?.()}{:else if title !== undefined && title !== null}{title}{/if}
          </span>
          {#if loading}
            <span
              class={cm.cn(cm.textSize('5xl'), cm.fontWeight('bold'))}
              role="status"
              aria-live="polite"
            >
              {loadingLabel}
            </span>
          {:else}
            <div class={cm.flex({ align: 'baseline', gap: 'xs' })}>
              <span
                class={cm.cn(
                  cm.textSize('5xl'),
                  cm.fontWeight('extrabold'),
                  cm.heroMetricCardValue,
                )}
              >
                {#if typeof value === 'function'}{@render value?.()}{:else if value !== undefined && value !== null}{value}{/if}
              </span>
              {#if hasUnit}
                <PresentWhileContent
                  tag="span"
                  class={cm.cn(cm.textSize('lg'), cm.fontWeight('medium'), cm.textMuted)}
                >
                  {#if typeof unit === 'function'}{@render unit?.()}{:else}{unit}{/if}
                </PresentWhileContent>
              {/if}
            </div>
          {/if}
          {#if !loading && trend}
            <HeroMetricTrendChip {trend} />
          {/if}
          {#if !loading && subtitle}
            <PresentWhileContent tag="span" class={cm.cn(cm.textSize('sm'), cm.textMuted)}>
              {#if typeof subtitle === 'function'}{@render subtitle?.()}{:else}{subtitle}{/if}
            </PresentWhileContent>
          {/if}
        </div>
        {#if rightSlot}
          <div bind:this={rightEl} class={cm.flex({ align: 'center', justify: 'center' })}>
            {#if progressRing}
              {#if typeof progressRing === 'function'}{@render progressRing?.()}{:else}{progressRing}{/if}
            {/if}
            {#if !ringRenders && icon}
              {#if typeof icon === 'function'}{@render icon?.()}{:else}{icon}{/if}
            {/if}
          </div>
        {/if}
      {/if}
      {#if typeof children === 'function'}<ContentOrElse bind:present={childrenPresent}
          >{@render children?.()}</ContentOrElse
        >{:else if children !== undefined && children !== null}{children}{/if}
    </div>
  </div>
</Card>
