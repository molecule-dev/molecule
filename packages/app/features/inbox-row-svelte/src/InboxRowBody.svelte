<script lang="ts">
  import { getClassMap } from '@molecule/app-ui'

  import type { InboxRowBodyProps } from './types.js'

  let { children, className, dataMolId }: InboxRowBodyProps = $props()
  const cm = $derived(getClassMap())
</script>

<div data-mol-id={dataMolId} class={cm.cn(cm.flex1, cm.stack(0), className)} style:min-width="0px">
  {#if typeof children === 'function'}{@render children?.()}{:else if children !== undefined && children !== null}{children}{/if}
</div>
