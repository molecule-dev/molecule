<!--
  ComparisonRowPrevious: muted, struck-through previous-period value for ComparisonRow.
-->
<script lang="ts">
  import { getClassMap } from '@molecule/app-ui'

  import type { ComparisonRowPreviousProps } from './types.js'

  let { children, className, dataMolId }: ComparisonRowPreviousProps = $props()

  const cm = $derived(getClassMap())
</script>

<span
  data-mol-id={dataMolId}
  class={cm.cn(cm.textSize('xs'), className)}
  style="text-decoration: line-through; opacity: 0.6"
  >{#if typeof children === 'function'}{@render children?.()}{:else if children !== undefined && children !== null}{children}{/if}</span
>
