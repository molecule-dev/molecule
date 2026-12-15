<!--
  ForumThreadRowBody: main flex-1 content column for ForumThreadRow.
-->
<script lang="ts">
  import { getClassMap } from '@molecule/app-ui'

  import type { ForumThreadRowBodyProps } from './types.js'

  let { children, className, dataMolId }: ForumThreadRowBodyProps = $props()
  const cm = $derived(getClassMap())
</script>

<div class={cm.cn(cm.flex1, cm.stack(1), className)} data-mol-id={dataMolId}>
  {#if typeof children === 'function'}{@render children?.()}{:else if children !== undefined && children !== null}{children}{/if}
</div>
