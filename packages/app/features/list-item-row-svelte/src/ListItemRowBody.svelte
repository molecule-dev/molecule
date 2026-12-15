<script lang="ts">
  import { getClassMap } from '@molecule/app-ui'

  import type { ListItemRowBodyProps } from './types.js'

  let { children, className, dataMolId }: ListItemRowBodyProps = $props()
  const cm = $derived(getClassMap())
</script>

<div data-mol-id={dataMolId} class={cm.cn(cm.flex1, cm.stack(0), className)}>
  {#if typeof children === 'function'}{@render children?.()}{:else if children !== undefined && children !== null}{children}{/if}
</div>
