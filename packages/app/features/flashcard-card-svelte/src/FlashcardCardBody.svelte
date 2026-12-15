<!--
  FlashcardCardBody: primary face content region for composing a FlashcardCard.
-->
<script lang="ts">
  import { getClassMap } from '@molecule/app-ui'

  import type { FlashcardCardBodyProps } from './types.js'

  let { children, className, dataMolId }: FlashcardCardBodyProps = $props()
  const cm = $derived(getClassMap())
</script>

<div
  class={cm.cn(cm.sp('p', 6), cm.textCenter, cm.textSize('xl'), className)}
  data-mol-id={dataMolId}
>
  {#if typeof children === 'function'}{@render children?.()}{:else if children !== undefined && children !== null}{children}{/if}
</div>
