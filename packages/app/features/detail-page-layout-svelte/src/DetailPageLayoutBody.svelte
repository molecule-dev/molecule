<script lang="ts">
  import { getClassMap } from '@molecule/app-ui'

  import type { DetailPageLayoutBodyProps } from './types.js'

  let { children, className, dataMolId }: DetailPageLayoutBodyProps = $props()

  const cm = $derived(getClassMap())
</script>

<div
  data-mol-id={dataMolId}
  class={cm.cn(cm.flex({ align: 'start', gap: 'lg', direction: 'row' }), className)}
>
  {#if typeof children === 'function'}{@render children?.()}{:else if children !== undefined && children !== null}{children}{/if}
</div>
