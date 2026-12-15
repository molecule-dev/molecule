<script lang="ts">
  import { getClassMap } from '@molecule/app-ui'

  import type { ContentPageShellSubtitleProps } from './types.js'

  let { children, className, dataMolId }: ContentPageShellSubtitleProps = $props()
  const cm = $derived(getClassMap())
</script>

<p
  data-mol-id={dataMolId}
  class={cm.cn(cm.textSize('base'), cm.sp('mt', 3), cm.legalPagesHeroSubtitle, className)}
>
  {#if typeof children === 'function'}{@render children?.()}{:else if children !== undefined && children !== null}{children}{/if}
</p>
