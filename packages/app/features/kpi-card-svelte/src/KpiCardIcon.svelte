<!-- Container for a leading metric icon. -->
<script lang="ts">
  import { getClassMap } from '@molecule/app-ui'

  import type { KpiCardIconProps } from './types.js'

  let { children, className, dataMolId }: KpiCardIconProps = $props()

  const cm = $derived(getClassMap())
</script>

<span class={cm.cn(cm.shrink0, className)} data-mol-id={dataMolId}>
  {#if typeof children === 'function'}{@render children?.()}{:else if children != null}{children}{/if}
</span>
