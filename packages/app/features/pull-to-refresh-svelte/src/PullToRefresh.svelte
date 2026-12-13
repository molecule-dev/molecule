<script lang="ts">
  import { useLocale, useTranslation } from '@molecule/app-svelte'
  import { getClassMap } from '@molecule/app-ui'

  import { createPullToRefresh } from './controller.js'
  import type { PullToRefreshProps, PullToRefreshState } from './types.js'

  let {
    onRefresh,
    threshold = 80,
    slack = 10,
    cooldownMs = 1500,
    disabled = false,
    triggerMode = 'release',
    pullLabel,
    releaseLabel,
    refreshingLabel,
    renderIndicator,
    className,
    children,
  }: PullToRefreshProps = $props()

  const { t } = useTranslation()
  const activeLocale = useLocale()
  let pullState = $state<PullToRefreshState>({ phase: 'idle', distance: 0, progress: 0 })

  $effect(() => {
    const controller = createPullToRefresh({
      onRefresh: () => onRefresh(),
      threshold,
      slack,
      cooldownMs,
      disabled,
      triggerMode,
      onStateChange: (next) => {
        pullState = next
      },
    })
    return () => controller.destroy()
  })

  const cm = $derived(getClassMap())
  const label = $derived.by(() => {
    void $activeLocale
    if (pullState.phase === 'refreshing') {
      return (
        refreshingLabel ?? t('pullToRefresh.refreshing', undefined, { defaultValue: 'Refreshing…' })
      )
    }
    if (pullState.phase === 'ready') {
      return (
        releaseLabel ??
        t('pullToRefresh.release', undefined, { defaultValue: 'Release to refresh' })
      )
    }
    return pullLabel ?? t('pullToRefresh.pull', undefined, { defaultValue: 'Pull to refresh' })
  })
  const overlayClass = $derived(
    cm.cn(
      cm.position('fixed'),
      cm.zIndex(40),
      cm.offset('top', 2),
      cm.offset('left', 0),
      cm.offset('right', 0),
      cm.flex({ justify: 'center' }),
    ),
  )
  const pillClass = $derived(
    cm.cn(
      cm.surface,
      cm.sp('px', 3),
      cm.sp('py', 1),
      cm.cornerRadius('full'),
      cm.textSize('xs'),
      cm.fontWeight('medium'),
      cm.textColor('secondary'),
    ),
  )
</script>

<div
  data-mol-id="pull-to-refresh"
  data-phase={pullState.phase}
  data-pull={Math.round(pullState.distance)}
  class={className}
>
  {#if pullState.phase !== 'idle'}
    <div role="status" aria-live="polite" aria-label={label} class={overlayClass}>
      {#if renderIndicator}
        {@render renderIndicator?.(pullState)}
      {:else}
        <span class={pillClass}>{label}</span>
      {/if}
    </div>
  {/if}
  {#if children}
    {@render children?.()}
  {/if}
</div>
