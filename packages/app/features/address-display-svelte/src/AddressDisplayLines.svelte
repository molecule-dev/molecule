<!--
  AddressDisplayLines: address lines container for a composed AddressDisplay.
-->
<script lang="ts">
  import { getClassMap } from '@molecule/app-ui'

  import type { AddressDisplayLinesProps } from './types.js'

  let { children, className, dataMolId }: AddressDisplayLinesProps = $props()

  const cm = $derived(getClassMap())
</script>

<address class={cm.cn(cm.stack(0), className)} style="font-style: normal" data-mol-id={dataMolId}>
  {#if typeof children === 'function'}{@render children?.()}{:else if children !== undefined && children !== null}{children}{/if}
</address>
