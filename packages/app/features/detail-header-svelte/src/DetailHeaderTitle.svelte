<script lang="ts">
  import { getClassMap } from '@molecule/app-ui'

  import type { DetailHeaderTitleProps } from './types.js'

  let { children, className, dataMolId }: DetailHeaderTitleProps = $props()

  const cm = $derived(getClassMap())
</script>

<h1 data-mol-id={dataMolId} class={cm.cn(cm.textSize('2xl'), cm.fontWeight('bold'), className)}>
  {#if typeof children === 'function'}{@render children?.()}{:else if children !== undefined && children !== null}{children}{/if}
</h1>
