<script lang="ts">
  import { getClassMap } from '@molecule/app-ui'

  import type { RelatedItemsCardHeaderProps } from './types.js'

  let { children, className, dataMolId }: RelatedItemsCardHeaderProps = $props()
  const cm = $derived(getClassMap())
</script>

<header
  class={cm.cn(cm.flex({ justify: 'between', align: 'center', gap: 'sm' }), className)}
  data-mol-id={dataMolId}
>
  {#if typeof children === 'function'}{@render children?.()}{:else if children !== undefined && children !== null}{children}{/if}
</header>
