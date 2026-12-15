<script lang="ts">
  import { getClassMap } from '@molecule/app-ui'

  import type { ProgressCardTitleProps } from './types.js'

  let { id, children, className, dataMolId }: ProgressCardTitleProps = $props()
  const cm = $derived(getClassMap())
</script>

<h3
  {id}
  class={cm.cn(cm.textSize('base'), cm.fontWeight('semibold'), className)}
  data-mol-id={dataMolId}
>
  {#if typeof children === 'function'}{@render children?.()}{:else if children !== undefined && children !== null}{children}{/if}
</h3>
