<!--
  AddressDisplayLeading: leading icon / avatar container for a composed
  AddressDisplay.
-->
<script lang="ts">
  import { getClassMap } from '@molecule/app-ui'

  import type { AddressDisplayLeadingProps } from './types.js'

  let { children, className, dataMolId }: AddressDisplayLeadingProps = $props()

  const cm = $derived(getClassMap())
</script>

<div class={cm.cn(cm.shrink0, className)} data-mol-id={dataMolId}>
  {#if typeof children === 'function'}{@render children?.()}{:else if children !== undefined && children !== null}{children}{/if}
</div>
