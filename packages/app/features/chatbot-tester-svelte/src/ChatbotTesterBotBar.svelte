<!--
  ChatbotTesterBotBar: top bar container for bot-selection controls in
  ChatbotTester.
-->
<script lang="ts">
  import { getClassMap } from '@molecule/app-ui'

  import type { ChatbotTesterBotBarProps } from './types.js'

  let { children, className, dataMolId }: ChatbotTesterBotBarProps = $props()

  const cm = $derived(getClassMap())
</script>

<div
  data-mol-id={dataMolId}
  class={cm.cn(
    cm.flex({ align: 'center' }),
    cm.sp('px', 6),
    cm.sp('py', 3),
    cm.chatbotTesterBotBar,
    className,
  )}
>
  {#if typeof children === 'function'}{@render children?.()}{:else if children !== undefined && children !== null}{children}{/if}
</div>
