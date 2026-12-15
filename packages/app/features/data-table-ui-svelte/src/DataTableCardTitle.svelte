<script lang="ts">
  import { getClassMap } from '@molecule/app-ui'

  import type { DataTableCardTitleProps } from './types.js'

  let { children, className, dataMolId }: DataTableCardTitleProps = $props()

  const cm = $derived(getClassMap())
</script>

<h3
  data-mol-id={dataMolId}
  class={cm.cn(cm.textSize('xl'), cm.fontWeight('bold'), cm.dataTableCardTitle, className)}
>
  {#if typeof children === 'function'}{@render children?.()}{:else if children !== undefined && children !== null}{children}{/if}
</h3>
