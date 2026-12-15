<!-- Footer row for ShareLinkCard controls or secondary actions. -->
<script lang="ts">
  import { getClassMap } from '@molecule/app-ui'

  import type { ShareLinkCardFooterProps } from './types.js'

  let { children, className, dataMolId }: ShareLinkCardFooterProps = $props()

  const cm = $derived(getClassMap())
</script>

<div
  class={cm.cn(cm.flex({ align: 'center', justify: 'between', gap: 'sm' }), className)}
  data-mol-id={dataMolId}
>
  {#if typeof children === 'function'}{@render children?.()}{:else if children != null}{children}{/if}
</div>
