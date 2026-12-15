<!-- Supporting text for the metric. -->
<script lang="ts">
  import { getClassMap } from '@molecule/app-ui'

  import type { KpiCardSubtitleProps } from './types.js'

  let { children, className, dataMolId }: KpiCardSubtitleProps = $props()

  const cm = $derived(getClassMap())
</script>

<span class={cm.cn(cm.textSize('sm'), className)} data-mol-id={dataMolId}>
  {#if typeof children === 'function'}{@render children?.()}{:else if children != null}{children}{/if}
</span>
