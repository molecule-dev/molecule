<!--
  LimitsList: the Svelte counterpart of `@molecule/app-billing-react`'s
  `LimitsList` — the container of a tier's feature list, rendered as a stacked
  `<ul>`. Same DOM for the same input; the rows arrive as the default snippet.
-->
<script lang="ts">
  import { getClassMap } from '@molecule/app-ui'

  import type { LimitsListProps } from './types.js'

  let { children, className }: LimitsListProps = $props()

  const cm = $derived(getClassMap())
</script>

<ul class={cm.cn(cm.stack(3), className)} data-mol-id="pricing-limits-list">
  {#if typeof children === 'function'}
    {@render children?.()}
  {:else if children !== undefined && children !== null}
    {children}
  {/if}
</ul>
