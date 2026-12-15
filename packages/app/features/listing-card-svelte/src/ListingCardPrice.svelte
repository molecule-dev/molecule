<!--
  ListingCardPrice: the Svelte counterpart of
  `@molecule/app-listing-card-react`'s `ListingCardPrice`.
-->
<script lang="ts">
  import { getClassMap } from '@molecule/app-ui'

  import type { ListingCardPriceProps } from './types.js'

  let { children, className, dataMolId }: ListingCardPriceProps = $props()

  const cm = $derived(getClassMap())
</script>

<p data-mol-id={dataMolId} class={cm.cn(cm.textSize('lg'), cm.fontWeight('bold'), className)}>
  {#if typeof children === 'function'}{@render children?.()}{:else}{children ?? ''}{/if}
</p>
