<!--
  ChartCardHeader: the Svelte counterpart of `@molecule/app-chart-wrapper-react`'s
  `ChartCardHeader` — composable header row inside a `ChartCard`.
-->
<script lang="ts">
  import { getClassMap } from '@molecule/app-ui'

  import type { ChartCardHeaderProps } from './types.js'

  let { children, className, dataMolId }: ChartCardHeaderProps = $props()

  const cm = $derived(getClassMap())
</script>

<header
  class={cm.cn(cm.flex({ justify: 'between', align: 'start', gap: 'sm' }), className)}
  data-mol-id={dataMolId}
>
  {#if typeof children === 'function'}
    {@render children?.()}
  {:else if children !== undefined && children !== null}
    {children}
  {/if}
</header>
