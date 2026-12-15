<!-- Footer / CTA container for SubscriptionPlanCard. -->
<script lang="ts">
  import { getClassMap } from '@molecule/app-ui'

  import type { SubscriptionPlanCardFooterProps } from './types.js'

  let { children, className, dataMolId }: SubscriptionPlanCardFooterProps = $props()

  const cm = $derived(getClassMap())
</script>

<div class={cm.cn(cm.flex({ align: 'center', gap: 'sm' }), className)} data-mol-id={dataMolId}>
  {#if typeof children === 'function'}{@render children?.()}{:else if children != null}{children}{/if}
</div>
