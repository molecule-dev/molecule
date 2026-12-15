<script lang="ts">
  import { getClassMap } from '@molecule/app-ui'

  import type { DetailHeaderMainProps } from './types.js'

  let { children, className, dataMolId }: DetailHeaderMainProps = $props()

  const cm = $derived(getClassMap())
</script>

<div
  data-mol-id={dataMolId}
  class={cm.cn(
    cm.flex({ justify: 'between', align: 'center', gap: 'md', wrap: 'wrap' }),
    className,
  )}
>
  {#if typeof children === 'function'}{@render children?.()}{:else if children !== undefined && children !== null}{children}{/if}
</div>
