<!-- Centered container for a QR code inside ShareLinkCard. -->
<script lang="ts">
  import { getClassMap } from '@molecule/app-ui'

  import type { ShareLinkCardQrProps } from './types.js'

  let { children, className, dataMolId }: ShareLinkCardQrProps = $props()

  const cm = $derived(getClassMap())
</script>

<div
  class={cm.cn(cm.flex({ align: 'center', justify: 'center' }), cm.sp('py', 2), className)}
  data-mol-id={dataMolId}
>
  {#if typeof children === 'function'}{@render children?.()}{:else if children != null}{children}{/if}
</div>
