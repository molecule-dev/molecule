<script lang="ts">
  import { getClassMap } from '@molecule/app-ui'

  import type { ListItemRowTitleProps } from './types.js'

  let { children, className, dataMolId }: ListItemRowTitleProps = $props()
  const cm = $derived(getClassMap())
</script>

<div data-mol-id={dataMolId} class={cm.cn(cm.textSize('sm'), cm.fontWeight('semibold'), className)}>
  {#if typeof children === 'function'}{@render children?.()}{:else if children !== undefined && children !== null}{children}{/if}
</div>
