<script lang="ts">
  import { getClassMap } from '@molecule/app-ui'

  import type { ProgressCardFooterProps } from './types.js'

  let { children, className, dataMolId }: ProgressCardFooterProps = $props()
  const cm = $derived(getClassMap())
</script>

<div
  class={cm.cn(cm.flex({ justify: 'between', align: 'center', gap: 'sm' }), className)}
  data-mol-id={dataMolId}
>
  {#if typeof children === 'function'}{@render children?.()}{:else if children !== undefined && children !== null}{children}{/if}
</div>
