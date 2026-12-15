<!--
  ChatbotTesterError: error alert region for ChatbotTester.
-->
<script lang="ts">
  import { getClassMap } from '@molecule/app-ui'

  import type { ChatbotTesterErrorProps } from './types.js'

  let { children, className, dataMolId }: ChatbotTesterErrorProps = $props()

  const cm = $derived(getClassMap())
</script>

<p
  role="alert"
  data-mol-id={dataMolId}
  class={cm.cn(cm.textSize('sm'), cm.sp('px', 6), cm.sp('py', 2), cm.textError, className)}
>
  {#if typeof children === 'function'}{@render children?.()}{:else if children !== undefined && children !== null}{children}{/if}
</p>
