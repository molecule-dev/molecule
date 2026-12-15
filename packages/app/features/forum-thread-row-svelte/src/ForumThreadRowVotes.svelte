<!--
  ForumThreadRowVotes: leading vote score or controls column for ForumThreadRow.
-->
<script lang="ts">
  import { getClassMap } from '@molecule/app-ui'

  import type { ForumThreadRowVotesProps } from './types.js'

  let { children, className, dataMolId }: ForumThreadRowVotesProps = $props()
  const cm = $derived(getClassMap())
</script>

<div class={cm.cn(cm.shrink0, cm.textCenter, cm.stack(0), className)} data-mol-id={dataMolId}>
  {#if typeof children === 'function'}{@render children?.()}{:else if children !== undefined && children !== null}{children}{/if}
</div>
