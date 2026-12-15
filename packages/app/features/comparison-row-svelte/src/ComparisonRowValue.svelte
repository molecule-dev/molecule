<!--
  ComparisonRowValue: primary current-period value for ComparisonRow.
-->
<script lang="ts">
  import { getClassMap } from '@molecule/app-ui'

  import type { ComparisonRowValueProps } from './types.js'

  let { children, className, dataMolId }: ComparisonRowValueProps = $props()

  const cm = $derived(getClassMap())
</script>

<span data-mol-id={dataMolId} class={cm.cn(cm.textSize('lg'), cm.fontWeight('bold'), className)}
  >{#if typeof children === 'function'}{@render children?.()}{:else if children !== undefined && children !== null}{children}{/if}</span
>
