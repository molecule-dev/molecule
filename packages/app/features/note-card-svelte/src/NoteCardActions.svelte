<!--
  NoteCardActions: interactive actions sub-component for composing a NoteCard.
-->
<script lang="ts">
  import { getClassMap } from '@molecule/app-ui'

  import type { NoteCardActionsProps } from './types.js'

  let { children, className, dataMolId }: NoteCardActionsProps = $props()

  const cm = $derived(getClassMap())
</script>

<div data-mol-id={dataMolId} class={cm.cn(cm.position('relative'), className)}>
  {#if typeof children === 'function'}{@render children?.()}{:else if children !== undefined && children !== null}{children}{/if}
</div>
