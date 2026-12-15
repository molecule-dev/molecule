<!--
  HeroMetricCardTitle: uppercase muted title label for composing HeroMetricCard.
-->
<script lang="ts">
  import { getClassMap } from '@molecule/app-ui'

  import type { HeroMetricCardTitleProps } from './types.js'

  let { children, className, dataMolId }: HeroMetricCardTitleProps = $props()
  const cm = $derived(getClassMap())
</script>

<span
  class={cm.cn(
    cm.textSize('xs'),
    cm.fontWeight('bold'),
    cm.uppercase,
    cm.trackingWide,
    cm.textMuted,
    className,
  )}
  data-mol-id={dataMolId}
>
  {#if typeof children === 'function'}{@render children?.()}{:else if children !== undefined && children !== null}{children}{/if}
</span>
