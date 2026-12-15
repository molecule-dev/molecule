<!-- Plan name heading for SubscriptionPlanCard. -->
<script lang="ts">
  import { getClassMap } from '@molecule/app-ui'

  import type { SubscriptionPlanCardTitleProps } from './types.js'

  let { children, className, dataMolId }: SubscriptionPlanCardTitleProps = $props()

  const cm = $derived(getClassMap())
</script>

<h3 class={cm.cn(cm.textSize('xl'), cm.fontWeight('bold'), className)} data-mol-id={dataMolId}>
  {#if typeof children === 'function'}{@render children?.()}{:else if children != null}{children}{/if}
</h3>
