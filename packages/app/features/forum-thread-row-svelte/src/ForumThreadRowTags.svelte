<!--
  ForumThreadRowTags: tag chips row region for composing ForumThreadRow.
-->
<script lang="ts">
  import { getClassMap } from '@molecule/app-ui'

  import type { ForumThreadRowTagsProps } from './types.js'

  let { children, className, dataMolId }: ForumThreadRowTagsProps = $props()
  const cm = $derived(getClassMap())
</script>

<div
  class={cm.cn(cm.flex({ align: 'center', gap: 'xs', wrap: 'wrap' }), className)}
  style="align-self: flex-start"
  data-mol-id={dataMolId}
>
  {#if typeof children === 'function'}{@render children?.()}{:else if children !== undefined && children !== null}{children}{/if}
</div>
