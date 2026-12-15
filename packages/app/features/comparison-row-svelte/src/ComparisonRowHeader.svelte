<!--
  ComparisonRowHeader: left-side label/period stack for ComparisonRow.
-->
<script lang="ts">
  import { getClassMap } from '@molecule/app-ui'

  import type { ComparisonRowHeaderProps } from './types.js'

  let { children, className, dataMolId }: ComparisonRowHeaderProps = $props()

  const cm = $derived(getClassMap())
</script>

<div data-mol-id={dataMolId} class={cm.cn(cm.stack(0), className)}>
  {#if typeof children === 'function'}{@render children?.()}{:else if children !== undefined && children !== null}{children}{/if}
</div>
