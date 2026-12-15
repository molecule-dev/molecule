<script lang="ts">
  import { getClassMap } from '@molecule/app-ui'

  import type { ListItemRowSubtitleProps } from './types.js'

  let { children, className, dataMolId }: ListItemRowSubtitleProps = $props()
  const cm = $derived(getClassMap())
</script>

<div data-mol-id={dataMolId} class={cm.cn(cm.textSize('sm'), className)}>
  {#if typeof children === 'function'}{@render children?.()}{:else if children !== undefined && children !== null}{children}{/if}
</div>
