<!--
  ForumThreadRowHeader: header row region for composing badges and title inside ForumThreadRow.
-->
<script lang="ts">
  import { getClassMap } from '@molecule/app-ui'

  import type { ForumThreadRowHeaderProps } from './types.js'

  let { children, className, dataMolId }: ForumThreadRowHeaderProps = $props()
  const cm = $derived(getClassMap())
</script>

<header
  class={cm.cn(cm.flex({ align: 'center', gap: 'sm', wrap: 'wrap' }), className)}
  data-mol-id={dataMolId}
>
  {#if typeof children === 'function'}{@render children?.()}{:else if children !== undefined && children !== null}{children}{/if}
</header>
