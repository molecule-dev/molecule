<!--
  HeroMetricCardValue: large display metric value for composing HeroMetricCard.
-->
<script lang="ts">
  import { getClassMap } from '@molecule/app-ui'

  import type { HeroMetricCardValueProps } from './types.js'

  let { children, className, dataMolId }: HeroMetricCardValueProps = $props()
  const cm = $derived(getClassMap())
</script>

<span
  class={cm.cn(cm.textSize('5xl'), cm.fontWeight('extrabold'), cm.heroMetricCardValue, className)}
  data-mol-id={dataMolId}
>
  {#if typeof children === 'function'}{@render children?.()}{:else if children !== undefined && children !== null}{children}{/if}
</span>
