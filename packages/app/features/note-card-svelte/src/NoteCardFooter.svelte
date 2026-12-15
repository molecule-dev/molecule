<!--
  NoteCardFooter: footer row sub-component for composing a NoteCard.
-->
<script lang="ts">
  import { getClassMap } from '@molecule/app-ui'

  import type { NoteCardFooterProps } from './types.js'

  let { children, className, dataMolId }: NoteCardFooterProps = $props()

  const cm = $derived(getClassMap())
</script>

<footer
  data-mol-id={dataMolId}
  class={cm.cn(cm.flex({ align: 'center', justify: 'between', gap: 'sm' }), className)}
>
  {#if typeof children === 'function'}{@render children?.()}{:else if children !== undefined && children !== null}{children}{/if}
</footer>
