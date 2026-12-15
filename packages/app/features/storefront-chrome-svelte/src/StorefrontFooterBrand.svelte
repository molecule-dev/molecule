<!-- Brand column wrapper for StorefrontFooter. -->
<script lang="ts">
  import { getClassMap } from '@molecule/app-ui'

  import type { StorefrontFooterBrandProps } from './types.js'

  let { children, className, dataMolId }: StorefrontFooterBrandProps = $props()

  const cm = $derived(getClassMap())
</script>

<div class={cm.cn(cm.storefrontChromeFooterBrandCol, className)} data-mol-id={dataMolId}>
  {#if typeof children === 'function'}{@render children?.()}{:else if children != null}{children}{/if}
</div>
