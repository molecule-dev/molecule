<!--
  FlashcardCardActions: action grid region for composing grade or reveal controls
  inside a FlashcardCard.
-->
<script lang="ts">
  import { getClassMap } from '@molecule/app-ui'

  import type { FlashcardCardActionsProps } from './types.js'

  let { children, className, dataMolId }: FlashcardCardActionsProps = $props()
  const cm = $derived(getClassMap())
</script>

<div class={cm.cn(cm.grid({ cols: 4, gap: 'sm' }), className)} data-mol-id={dataMolId}>
  {#if typeof children === 'function'}{@render children?.()}{:else if children !== undefined && children !== null}{children}{/if}
</div>
