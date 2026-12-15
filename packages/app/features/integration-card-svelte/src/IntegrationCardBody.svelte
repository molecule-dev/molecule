<script lang="ts">
  import { getClassMap } from '@molecule/app-ui'

  import type { IntegrationCardBodyProps } from './types.js'

  let { children, className, dataMolId }: IntegrationCardBodyProps = $props()
  const cm = $derived(getClassMap())
</script>

<div class={cm.cn(cm.flex1, cm.stack(2), className)} data-mol-id={dataMolId}>
  {#if typeof children === 'function'}{@render children?.()}{:else if children !== undefined && children !== null}{children}{/if}
</div>
