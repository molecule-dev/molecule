<script lang="ts">
  import { getClassMap } from '@molecule/app-ui'

  import type { ProgressCardHeaderProps } from './types.js'

  let { children, className, dataMolId }: ProgressCardHeaderProps = $props()
  const cm = $derived(getClassMap())
</script>

<div
  class={cm.cn(cm.flex({ justify: 'between', align: 'start', gap: 'sm' }), className)}
  data-mol-id={dataMolId}
>
  {#if typeof children === 'function'}{@render children?.()}{:else if children !== undefined && children !== null}{children}{/if}
</div>
