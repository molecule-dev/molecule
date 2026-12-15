<!--
  HeroMetricCardAside: right-side visual region for composing HeroMetricCard.
-->
<script lang="ts">
  import { getClassMap } from '@molecule/app-ui'

  import type { HeroMetricCardAsideProps } from './types.js'

  let { children, className, dataMolId }: HeroMetricCardAsideProps = $props()
  const cm = $derived(getClassMap())
</script>

<div
  class={cm.cn(cm.flex({ align: 'center', justify: 'center' }), className)}
  data-mol-id={dataMolId}
>
  {#if typeof children === 'function'}{@render children?.()}{:else if children !== undefined && children !== null}{children}{/if}
</div>
