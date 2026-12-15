<script lang="ts">
  import { getClassMap } from '@molecule/app-ui'

  import type { TickerRowMetaProps } from './types.js'

  let { children, className, dataMolId }: TickerRowMetaProps = $props()
  const cm = $derived(getClassMap())
</script>

<div
  data-mol-id={dataMolId}
  class={cm.cn(cm.textSize('xs'), cm.shrink0, cm.position('relative'), className)}
>
  {#if typeof children === 'function'}{@render children?.()}{:else if children !== undefined && children !== null}{children}{/if}
</div>
