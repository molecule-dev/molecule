<script lang="ts">
  import { getClassMap } from '@molecule/app-ui'

  import type { TickerRowPriceProps } from './types.js'

  let { children, className, dataMolId }: TickerRowPriceProps = $props()
  const cm = $derived(getClassMap())
</script>

<span
  data-mol-id={dataMolId}
  class={cm.cn(cm.textSize('sm'), cm.fontWeight('semibold'), className)}
>
  {#if typeof children === 'function'}{@render children?.()}{:else if children !== undefined && children !== null}{children}{/if}
</span>
