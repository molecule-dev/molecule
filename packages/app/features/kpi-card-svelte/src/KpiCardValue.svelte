<!-- Primary metric value. -->
<script lang="ts">
  import { getClassMap } from '@molecule/app-ui'

  import type { KpiCardValueProps } from './types.js'

  let { children, className, dataMolId, emphasizeValue }: KpiCardValueProps = $props()

  const cm = $derived(getClassMap())
</script>

<div
  class={cm.cn(
    cm.cn(cm.textSize('3xl'), cm.fontWeight(emphasizeValue ? 'extrabold' : 'bold')),
    className,
  )}
  data-mol-id={dataMolId}
>
  {#if typeof children === 'function'}{@render children?.()}{:else if children != null}{children}{/if}
</div>
