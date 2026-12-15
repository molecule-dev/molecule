<!--
  HeroMetricCardBody: primary metric column stack for composing HeroMetricCard.
-->
<script lang="ts">
  import { getClassMap } from '@molecule/app-ui'

  import type { HeroMetricCardBodyProps } from './types.js'

  let { children, className, dataMolId }: HeroMetricCardBodyProps = $props()
  const cm = $derived(getClassMap())
</script>

<div class={cm.cn(cm.stack(2), className)} data-mol-id={dataMolId}>
  {#if typeof children === 'function'}{@render children?.()}{:else if children !== undefined && children !== null}{children}{/if}
</div>
