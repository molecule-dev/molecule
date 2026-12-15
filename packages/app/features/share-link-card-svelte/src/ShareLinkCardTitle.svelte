<!-- Heading for ShareLinkCard. -->
<script lang="ts">
  import { getClassMap } from '@molecule/app-ui'

  import type { ShareLinkCardTitleProps } from './types.js'

  let { children, className, dataMolId }: ShareLinkCardTitleProps = $props()

  const cm = $derived(getClassMap())
</script>

<h3
  class={cm.cn(cm.textSize('base'), cm.fontWeight('semibold'), className)}
  data-mol-id={dataMolId}
>
  {#if typeof children === 'function'}{@render children?.()}{:else if children != null}{children}{/if}
</h3>
