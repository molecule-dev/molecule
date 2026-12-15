<script lang="ts">
  import { getClassMap } from '@molecule/app-ui'

  import type { IntegrationCardTitleProps } from './types.js'

  let { children, className, dataMolId }: IntegrationCardTitleProps = $props()
  const cm = $derived(getClassMap())
</script>

<h3
  class={cm.cn(cm.textSize('base'), cm.fontWeight('semibold'), className)}
  data-mol-id={dataMolId}
>
  {#if typeof children === 'function'}{@render children?.()}{:else if children !== undefined && children !== null}{children}{/if}
</h3>
