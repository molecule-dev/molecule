<!--
  AddressDisplayBody: content column for a composed AddressDisplay.
-->
<script lang="ts">
  import { getClassMap } from '@molecule/app-ui'

  import type { AddressDisplayBodyProps } from './types.js'

  let { children, className, dataMolId }: AddressDisplayBodyProps = $props()

  const cm = $derived(getClassMap())
</script>

<div class={cm.cn(cm.flex1, cm.stack(1), cm.textSize('sm'), className)} data-mol-id={dataMolId}>
  {#if typeof children === 'function'}{@render children?.()}{:else if children !== undefined && children !== null}{children}{/if}
</div>
