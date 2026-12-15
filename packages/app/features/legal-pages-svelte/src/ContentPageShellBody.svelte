<script lang="ts">
  import { getClassMap } from '@molecule/app-ui'

  import type { ContentPageShellBodyProps } from './types.js'

  let { children, className, dataMolId }: ContentPageShellBodyProps = $props()
  const cm = $derived(getClassMap())
</script>

<div
  data-mol-id={dataMolId}
  class={cm.cn(cm.surface, cm.sp('p', 8), cm.legalPagesContentCard, className)}
>
  {#if typeof children === 'function'}{@render children?.()}{:else if children !== undefined && children !== null}{children}{/if}
</div>
