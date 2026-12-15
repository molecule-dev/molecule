<!--
  ComparisonRowValues: right-side baseline-aligned values row for ComparisonRow.
-->
<script lang="ts">
  import { getClassMap } from '@molecule/app-ui'

  import type { ComparisonRowValuesProps } from './types.js'

  let { children, className, dataMolId }: ComparisonRowValuesProps = $props()

  const cm = $derived(getClassMap())
</script>

<div data-mol-id={dataMolId} class={cm.cn(cm.flex({ align: 'baseline', gap: 'sm' }), className)}>
  {#if typeof children === 'function'}{@render children?.()}{:else if children !== undefined && children !== null}{children}{/if}
</div>
