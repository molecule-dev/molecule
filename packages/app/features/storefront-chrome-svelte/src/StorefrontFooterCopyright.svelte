<!-- Copyright paragraph for StorefrontFooter. -->
<script lang="ts">
  import { getClassMap } from '@molecule/app-ui'

  import type { StorefrontFooterCopyrightProps } from './types.js'

  let { children, className, dataMolId }: StorefrontFooterCopyrightProps = $props()

  const cm = $derived(getClassMap())
</script>

<p
  class={cm.cn(cm.textSize('sm'), cm.storefrontChromeFooterCopyright, className)}
  data-mol-id={dataMolId}
>
  {#if typeof children === 'function'}{@render children?.()}{:else if children != null}{children}{/if}
</p>
