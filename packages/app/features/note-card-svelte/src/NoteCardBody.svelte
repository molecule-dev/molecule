<!--
  NoteCardBody: pre-wrapped body sub-component for composing a NoteCard.
-->
<script lang="ts">
  import { getClassMap } from '@molecule/app-ui'

  import type { NoteCardBodyProps } from './types.js'

  let { children, className, dataMolId }: NoteCardBodyProps = $props()

  const cm = $derived(getClassMap())
</script>

<div
  data-mol-id={dataMolId}
  class={cm.cn(cm.textSize('sm'), className)}
  style="white-space: pre-wrap"
>
  {#if typeof children === 'function'}{@render children?.()}{:else if children !== undefined && children !== null}{children}{/if}
</div>
