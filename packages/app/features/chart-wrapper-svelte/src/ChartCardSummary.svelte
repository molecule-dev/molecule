<!--
  ChartCardSummary: the Svelte counterpart of `@molecule/app-chart-wrapper-react`'s
  `ChartCardSummary` — composable KPI summary strip inside a `ChartCard`.
-->
<script lang="ts">
  import { getClassMap } from '@molecule/app-ui'

  import type { ChartCardSummaryProps } from './types.js'

  let { children, className, dataMolId }: ChartCardSummaryProps = $props()

  const cm = $derived(getClassMap())
</script>

<div
  class={cm.cn(cm.flex({ align: 'center', gap: 'md', wrap: 'wrap' }), className)}
  data-mol-id={dataMolId}
>
  {#if typeof children === 'function'}
    {@render children?.()}
  {:else if children !== undefined && children !== null}
    {children}
  {/if}
</div>
