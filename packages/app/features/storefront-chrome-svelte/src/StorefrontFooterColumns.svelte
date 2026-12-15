<!-- Multi-column grid wrapper for StorefrontFooter. -->
<script lang="ts">
  import { getClassMap } from '@molecule/app-ui'

  import type { StorefrontFooterColumnsProps } from './types.js'

  let { children, className, dataMolId }: StorefrontFooterColumnsProps = $props()

  const cm = $derived(getClassMap())
</script>

<div
  class={cm.cn(
    cm.maxW('[1280px]'),
    cm.mxAuto,
    cm.sp('px', 6),
    cm.grid({ cols: 1, gap: 'xl' }),
    cm.storefrontChromeFooterColumns,
    className,
  )}
  data-mol-id={dataMolId}
>
  {#if typeof children === 'function'}{@render children?.()}{:else if children != null}{children}{/if}
</div>
