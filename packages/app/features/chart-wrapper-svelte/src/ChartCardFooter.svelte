<!--
  ChartCardFooter: the Svelte counterpart of `@molecule/app-chart-wrapper-react`'s
  `ChartCardFooter` — composable footer container inside a `ChartCard`.
-->
<script lang="ts">
  import { getClassMap } from '@molecule/app-ui'

  import type { ChartCardFooterProps } from './types.js'

  let { children, className, dataMolId }: ChartCardFooterProps = $props()

  const cm = $derived(getClassMap())
</script>

<div class={className ? cm.cn(className) : undefined} data-mol-id={dataMolId}>
  {#if typeof children === 'function'}
    {@render children?.()}
  {:else if children !== undefined && children !== null}
    {children}
  {/if}
</div>
