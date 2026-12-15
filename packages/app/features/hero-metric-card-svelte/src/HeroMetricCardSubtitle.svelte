<!--
  HeroMetricCardSubtitle: supporting muted subtitle for composing HeroMetricCard.
-->
<script lang="ts">
  import { getClassMap } from '@molecule/app-ui'

  import type { HeroMetricCardSubtitleProps } from './types.js'

  let { children, className, dataMolId }: HeroMetricCardSubtitleProps = $props()
  const cm = $derived(getClassMap())
</script>

<span class={cm.cn(cm.textSize('sm'), cm.textMuted, className)} data-mol-id={dataMolId}>
  {#if typeof children === 'function'}{@render children?.()}{:else if children !== undefined && children !== null}{children}{/if}
</span>
