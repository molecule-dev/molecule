<!--
  ForumThreadRowExcerpt: body snippet paragraph (<p>) for composing ForumThreadRow.
-->
<script lang="ts">
  import { getClassMap } from '@molecule/app-ui'

  import type { ForumThreadRowExcerptProps } from './types.js'

  let { children, className, dataMolId }: ForumThreadRowExcerptProps = $props()
  const cm = $derived(getClassMap())
</script>

<p class={cm.cn(cm.textSize('sm'), className)} data-mol-id={dataMolId}>
  {#if typeof children === 'function'}{@render children?.()}{:else if children !== undefined && children !== null}{children}{/if}
</p>
