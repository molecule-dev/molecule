<!-- Group for the card's actions. -->
<script lang="ts">
  import { getClassMap } from '@molecule/app-ui'

  import type { KpiCardActionsProps } from './types.js'

  let { children, className, dataMolId }: KpiCardActionsProps = $props()

  const cm = $derived(getClassMap())
</script>

<div class={cm.cn(cm.flex({ align: 'center', gap: 'sm' }), className)} data-mol-id={dataMolId}>
  {#if typeof children === 'function'}{@render children?.()}{:else if children != null}{children}{/if}
</div>
