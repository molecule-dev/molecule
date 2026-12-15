<!--
  ChartCardBody: the Svelte counterpart of `@molecule/app-chart-wrapper-react`'s
  `ChartCardBody` — composable chart plot container inside a `ChartCard`.
-->
<script lang="ts">
  import { getClassMap } from '@molecule/app-ui'

  import type { ChartCardBodyProps } from './types.js'

  let { children, minChartHeight = 240, className, dataMolId }: ChartCardBodyProps = $props()

  const cm = $derived(getClassMap())
</script>

<div
  class={className ? cm.cn(className) : undefined}
  style="min-height: {minChartHeight}px"
  data-mol-id={dataMolId}
>
  {#if typeof children === 'function'}
    {@render children?.()}
  {:else if children !== undefined && children !== null}
    {children}
  {/if}
</div>
