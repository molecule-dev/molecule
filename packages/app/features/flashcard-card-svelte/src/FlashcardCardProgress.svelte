<!--
  FlashcardCardProgress: progress header region for composing a FlashcardCard.
-->
<script lang="ts">
  import { getClassMap } from '@molecule/app-ui'

  import type { FlashcardCardProgressProps } from './types.js'

  let { children, className, dataMolId }: FlashcardCardProgressProps = $props()
  const cm = $derived(getClassMap())
</script>

<div
  class={cm.cn(cm.textSize('xs'), cm.fontWeight('semibold'), cm.textCenter, className)}
  data-mol-id={dataMolId}
>
  {#if typeof children === 'function'}{@render children?.()}{:else if children !== undefined && children !== null}{children}{/if}
</div>
