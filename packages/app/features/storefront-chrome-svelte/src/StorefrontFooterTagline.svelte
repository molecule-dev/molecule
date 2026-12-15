<!-- Tagline paragraph for StorefrontFooter. -->
<script lang="ts">
  import { getClassMap } from '@molecule/app-ui'

  import type { StorefrontFooterTaglineProps } from './types.js'

  let { children, className, dataMolId }: StorefrontFooterTaglineProps = $props()

  const cm = $derived(getClassMap())
</script>

<p
  class={cm.cn(cm.textSize('sm'), cm.storefrontChromeFooterTagline, className)}
  data-mol-id={dataMolId}
>
  {#if typeof children === 'function'}{@render children?.()}{:else if children != null}{children}{/if}
</p>
