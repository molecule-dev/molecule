<!--
  HeroMetricCardUnit: muted unit suffix for composing HeroMetricCard.
-->
<script lang="ts">
  import { getClassMap } from '@molecule/app-ui'

  import type { HeroMetricCardUnitProps } from './types.js'

  let { children, className, dataMolId }: HeroMetricCardUnitProps = $props()
  const cm = $derived(getClassMap())
</script>

<span
  class={cm.cn(cm.textSize('lg'), cm.fontWeight('medium'), cm.textMuted, className)}
  data-mol-id={dataMolId}
>
  {#if typeof children === 'function'}{@render children?.()}{:else if children !== undefined && children !== null}{children}{/if}
</span>
