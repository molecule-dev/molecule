<!-- Single column wrapper for StorefrontFooter. -->
<script lang="ts">
  import { getClassMap } from '@molecule/app-ui'

  import type { StorefrontFooterColumnProps } from './types.js'

  let { children, className, dataMolId }: StorefrontFooterColumnProps = $props()

  const cm = $derived(getClassMap())
</script>

<div class={cm.cn(className) || undefined} data-mol-id={dataMolId}>
  {#if typeof children === 'function'}{@render children?.()}{:else if children != null}{children}{/if}
</div>
