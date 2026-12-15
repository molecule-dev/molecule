<script lang="ts">
  import { getClassMap } from '@molecule/app-ui'

  import type { RelatedItemsCardTitleProps } from './types.js'

  let { children, className, dataMolId }: RelatedItemsCardTitleProps = $props()
  const cm = $derived(getClassMap())
</script>

<h3
  class={cm.cn(cm.textSize('base'), cm.fontWeight('semibold'), className)}
  data-mol-id={dataMolId}
>
  {#if typeof children === 'function'}{@render children?.()}{:else if children !== undefined && children !== null}{children}{/if}
</h3>
