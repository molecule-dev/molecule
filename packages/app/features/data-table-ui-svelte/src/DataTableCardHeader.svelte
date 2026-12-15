<script lang="ts">
  import { getClassMap } from '@molecule/app-ui'

  import type { DataTableCardHeaderProps } from './types.js'

  let { children, className, dataMolId }: DataTableCardHeaderProps = $props()

  const cm = $derived(getClassMap())
</script>

<div
  data-mol-id={dataMolId}
  class={cm.cn(
    cm.flex({ justify: 'between', align: 'center' }),
    cm.sp('px', 8),
    cm.sp('pt', 8),
    className,
  )}
>
  {#if typeof children === 'function'}{@render children?.()}{:else if children !== undefined && children !== null}{children}{/if}
</div>
