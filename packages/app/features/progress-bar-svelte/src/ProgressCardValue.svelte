<script lang="ts">
  import { getClassMap } from '@molecule/app-ui'

  import type { ProgressCardValueProps } from './types.js'

  let { children, className, dataMolId }: ProgressCardValueProps = $props()
  const cm = $derived(getClassMap())
</script>

<span
  class={cm.cn(cm.textSize('sm'), cm.fontWeight('semibold'), className)}
  data-mol-id={dataMolId}
>
  {#if typeof children === 'function'}{@render children?.()}{:else if children !== undefined && children !== null}{children}{/if}
</span>
