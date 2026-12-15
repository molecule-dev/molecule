<!-- Group for the metric icon and title. -->
<script lang="ts">
  import { getClassMap } from '@molecule/app-ui'

  import type { KpiCardHeadingProps } from './types.js'

  let { children, className, dataMolId }: KpiCardHeadingProps = $props()

  const cm = $derived(getClassMap())
</script>

<div class={cm.cn(cm.flex({ align: 'center', gap: 'sm' }), className)} data-mol-id={dataMolId}>
  {#if typeof children === 'function'}{@render children?.()}{:else if children != null}{children}{/if}
</div>
