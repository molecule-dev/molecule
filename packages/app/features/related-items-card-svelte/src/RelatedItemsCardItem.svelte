<script lang="ts">
  import { getClassMap } from '@molecule/app-ui'

  import type { RelatedItemsCardItemProps } from './types.js'

  let { children, className, dataMolId }: RelatedItemsCardItemProps = $props()
  const cm = $derived(getClassMap())
</script>

<li class={cm.cn(className) || undefined} data-mol-id={dataMolId}>
  {#if typeof children === 'function'}{@render children?.()}{:else if children !== undefined && children !== null}{children}{/if}
</li>
