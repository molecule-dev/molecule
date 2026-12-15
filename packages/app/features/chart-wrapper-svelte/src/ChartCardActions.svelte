<!--
  ChartCardActions: the Svelte counterpart of `@molecule/app-chart-wrapper-react`'s
  `ChartCardActions` — composable right-aligned actions container inside a `ChartCardHeader`.
-->
<script lang="ts">
  import { getClassMap } from '@molecule/app-ui'

  import type { ChartCardActionsProps } from './types.js'

  let { children, className, dataMolId }: ChartCardActionsProps = $props()

  const cm = $derived(getClassMap())
</script>

<div class={cm.cn(cm.flex({ align: 'center', gap: 'sm' }), className)} data-mol-id={dataMolId}>
  {#if typeof children === 'function'}
    {@render children?.()}
  {:else if children !== undefined && children !== null}
    {children}
  {/if}
</div>
