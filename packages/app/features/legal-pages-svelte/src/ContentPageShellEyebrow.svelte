<script lang="ts">
  import { getClassMap } from '@molecule/app-ui'

  import type { ContentPageShellEyebrowProps } from './types.js'

  let { children, className, dataMolId }: ContentPageShellEyebrowProps = $props()
  const cm = $derived(getClassMap())
</script>

<p
  data-mol-id={dataMolId}
  class={cm.cn(
    cm.textSize('xs'),
    cm.fontWeight('bold'),
    cm.sp('mb', 3),
    cm.legalPagesHeroEyebrow,
    className,
  )}
>
  {#if typeof children === 'function'}{@render children?.()}{:else if children !== undefined && children !== null}{children}{/if}
</p>
