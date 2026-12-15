<!-- Primary price amount text for SubscriptionPlanCard. -->
<script lang="ts">
  import { getClassMap } from '@molecule/app-ui'

  import type { SubscriptionPlanCardAmountProps } from './types.js'

  let { children, className, dataMolId }: SubscriptionPlanCardAmountProps = $props()

  const cm = $derived(getClassMap())
</script>

<span class={cm.cn(cm.textSize('4xl'), cm.fontWeight('bold'), className)} data-mol-id={dataMolId}>
  {#if typeof children === 'function'}{@render children?.()}{:else if children != null}{children}{/if}
</span>
