<!-- Header row for a metric label and actions. -->
<script lang="ts">
  import { getClassMap } from '@molecule/app-ui'

  import type { KpiCardHeaderProps } from './types.js'

  let { children, className, dataMolId }: KpiCardHeaderProps = $props()

  const cm = $derived(getClassMap())
</script>

<div
  class={cm.cn(cm.flex({ justify: 'between', align: 'center', gap: 'sm' }), className)}
  data-mol-id={dataMolId}
>
  {#if typeof children === 'function'}{@render children?.()}{:else if children != null}{children}{/if}
</div>
