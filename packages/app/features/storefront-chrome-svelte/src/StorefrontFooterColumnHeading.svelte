<!-- Column heading for StorefrontFooter. -->
<script lang="ts">
  import { getClassMap } from '@molecule/app-ui'

  import type { StorefrontFooterColumnHeadingProps } from './types.js'

  let { children, className, dataMolId }: StorefrontFooterColumnHeadingProps = $props()

  const cm = $derived(getClassMap())
</script>

<h4
  class={cm.cn(
    cm.fontWeight('bold'),
    cm.sp('mb', 4),
    cm.textSize('sm'),
    cm.storefrontChromeFooterHeading,
    className,
  )}
  data-mol-id={dataMolId}
>
  {#if typeof children === 'function'}{@render children?.()}{:else if children != null}{children}{/if}
</h4>
