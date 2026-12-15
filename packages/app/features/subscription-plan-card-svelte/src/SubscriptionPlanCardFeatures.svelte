<!-- Feature checklist container for SubscriptionPlanCard. -->
<script lang="ts">
  import { getClassMap } from '@molecule/app-ui'

  import type { SubscriptionPlanCardFeaturesProps } from './types.js'

  let { children, className, dataMolId }: SubscriptionPlanCardFeaturesProps = $props()

  const cm = $derived(getClassMap())
</script>

<ul class={cm.cn(cm.stack(2), className)} data-mol-id={dataMolId}>
  {#if typeof children === 'function'}{@render children?.()}{:else if children != null}{children}{/if}
</ul>
