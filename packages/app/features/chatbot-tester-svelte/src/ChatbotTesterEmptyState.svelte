<!--
  ChatbotTesterEmptyState: centered empty-state region for ChatbotTester.
-->
<script lang="ts">
  import { getClassMap } from '@molecule/app-ui'

  import type { ChatbotTesterEmptyStateProps } from './types.js'

  let { children, className, dataMolId }: ChatbotTesterEmptyStateProps = $props()

  const cm = $derived(getClassMap())
</script>

<div
  data-mol-id={dataMolId}
  class={cm.cn(cm.flex1, cm.flex({ align: 'center', justify: 'center' }), className)}
>
  {#if typeof children === 'function'}{@render children?.()}{:else if children !== undefined && children !== null}{children}{/if}
</div>
