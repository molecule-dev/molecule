<!-- Brand mark heading block for StorefrontFooter. -->
<script lang="ts">
  import { getClassMap } from '@molecule/app-ui'

  import type { StorefrontFooterTitleProps } from './types.js'

  let { children, className, dataMolId }: StorefrontFooterTitleProps = $props()

  const cm = $derived(getClassMap())
</script>

<div
  class={cm.cn(cm.textSize('xl'), cm.sp('mb', 4), cm.storefrontChromeFooterBrand, className)}
  data-mol-id={dataMolId}
>
  {#if typeof children === 'function'}{@render children?.()}{:else if children != null}{children}{/if}
</div>
