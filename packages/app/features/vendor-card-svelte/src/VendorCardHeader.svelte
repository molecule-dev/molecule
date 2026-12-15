<script lang="ts">
  import { getClassMap } from '@molecule/app-ui'

  import type { VendorCardHeaderProps } from './types.js'

  let { children, className, dataMolId }: VendorCardHeaderProps = $props()
  const cm = $derived(getClassMap())
</script>

<header data-mol-id={dataMolId} class={cm.cn(cm.stack(0), className)}>
  {#if typeof children === 'function'}{@render children?.()}{:else if children !== undefined && children !== null}{children}{/if}
</header>
