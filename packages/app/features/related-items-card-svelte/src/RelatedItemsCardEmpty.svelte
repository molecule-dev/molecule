<script lang="ts">
  import { getClassMap } from '@molecule/app-ui'

  import type { RelatedItemsCardEmptyProps } from './types.js'

  let { children, className, dataMolId }: RelatedItemsCardEmptyProps = $props()
  const cm = $derived(getClassMap())
</script>

<div class={cm.cn(cm.textSize('sm'), className)} data-mol-id={dataMolId}>
  {#if typeof children === 'function'}{@render children?.()}{:else if children !== undefined && children !== null}{children}{/if}
</div>
