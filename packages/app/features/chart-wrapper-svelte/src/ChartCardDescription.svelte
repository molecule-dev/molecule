<!--
  ChartCardDescription: the Svelte counterpart of `@molecule/app-chart-wrapper-react`'s
  `ChartCardDescription` — composable supporting description inside a `ChartCard`.
-->
<script lang="ts">
  import { getClassMap } from '@molecule/app-ui'

  import type { ChartCardDescriptionProps } from './types.js'

  let { children, className, dataMolId }: ChartCardDescriptionProps = $props()

  const cm = $derived(getClassMap())
</script>

<p class={cm.cn(cm.textSize('sm'), className)} data-mol-id={dataMolId}>
  {#if typeof children === 'function'}
    {@render children?.()}
  {:else if children !== undefined && children !== null}
    {children}
  {/if}
</p>
