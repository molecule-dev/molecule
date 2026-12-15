<!-- Baseline-aligned price row for SubscriptionPlanCard. -->
<script lang="ts">
  import { getClassMap } from '@molecule/app-ui'

  import type { SubscriptionPlanCardPriceProps } from './types.js'

  let { children, className, dataMolId }: SubscriptionPlanCardPriceProps = $props()

  const cm = $derived(getClassMap())
</script>

<div class={cm.cn(cm.flex({ align: 'baseline', gap: 'xs' }), className)} data-mol-id={dataMolId}>
  {#if typeof children === 'function'}{@render children?.()}{:else if children != null}{children}{/if}
</div>
