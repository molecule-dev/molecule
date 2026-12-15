<!-- Label for the metric. -->
<script lang="ts">
  import { getClassMap } from '@molecule/app-ui'

  import type { KpiCardTitleProps } from './types.js'

  let { children, className, dataMolId, upperLabel }: KpiCardTitleProps = $props()

  const cm = $derived(getClassMap())
</script>

<span
  class={cm.cn(
    upperLabel
      ? cm.cn(cm.textSize('xs'), cm.fontWeight('bold'), cm.kpiCardTitleUppercase)
      : cm.cn(cm.textSize('sm'), cm.fontWeight('medium')),
    className,
  )}
  data-mol-id={dataMolId}
>
  {#if typeof children === 'function'}{@render children?.()}{:else if children != null}{children}{/if}
</span>
