<!--
  AddressDisplayName: name / label span for a composed AddressDisplay.
-->
<script lang="ts">
  import { getClassMap } from '@molecule/app-ui'

  import type { AddressDisplayNameProps } from './types.js'

  let { children, className, dataMolId }: AddressDisplayNameProps = $props()

  const cm = $derived(getClassMap())
</script>

<span class={cm.cn(cm.fontWeight('semibold'), className)} data-mol-id={dataMolId}
  >{#if typeof children === 'function'}{@render children?.()}{:else if children !== undefined && children !== null}{children}{/if}</span
>
