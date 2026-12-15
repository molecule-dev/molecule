<!-- Billing interval label for SubscriptionPlanCard. -->
<script lang="ts">
  import { getClassMap } from '@molecule/app-ui'

  import type { SubscriptionPlanCardIntervalProps } from './types.js'

  let { children, className, dataMolId }: SubscriptionPlanCardIntervalProps = $props()

  const cm = $derived(getClassMap())
</script>

<span class={cm.cn(cm.textSize('sm'), className)} data-mol-id={dataMolId}>
  {#if typeof children === 'function'}{@render children?.()}{:else if children != null}{children}{/if}
</span>
