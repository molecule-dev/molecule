<script lang="ts">
  import { getClassMap } from '@molecule/app-ui'

  import type { WikiPageHeaderTitleProps } from './types.js'

  let { children, className, dataMolId }: WikiPageHeaderTitleProps = $props()

  const cm = $derived(getClassMap())
</script>

<h1 data-mol-id={dataMolId} class={cm.cn(cm.textSize('3xl'), cm.fontWeight('bold'), className)}>
  {#if typeof children === 'function'}{@render children?.()}{:else if children !== undefined && children !== null}{children}{/if}
</h1>
