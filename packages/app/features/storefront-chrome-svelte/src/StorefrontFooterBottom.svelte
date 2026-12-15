<!-- Bottom divider row for StorefrontFooter. -->
<script lang="ts">
  import { getClassMap } from '@molecule/app-ui'

  import type { StorefrontFooterBottomProps } from './types.js'

  let { children, className, dataMolId }: StorefrontFooterBottomProps = $props()

  const cm = $derived(getClassMap())
</script>

<div
  class={cm.cn(
    cm.maxW('[1280px]'),
    cm.mxAuto,
    cm.sp('px', 6),
    cm.sp('pt', 12),
    cm.sp('mt', 12),
    cm.storefrontChromeFooterDivider,
    className,
  )}
  data-mol-id={dataMolId}
>
  {#if typeof children === 'function'}{@render children?.()}{:else if children != null}{children}{/if}
</div>
