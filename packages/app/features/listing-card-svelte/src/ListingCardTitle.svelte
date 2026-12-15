<!--
  ListingCardTitle: the Svelte counterpart of
  `@molecule/app-listing-card-react`'s `ListingCardTitle`.
-->
<script lang="ts">
  import { getClassMap } from '@molecule/app-ui'

  import type { ListingCardTitleProps } from './types.js'

  let { children, className, dataMolId }: ListingCardTitleProps = $props()

  const cm = $derived(getClassMap())
</script>

<h3
  data-mol-id={dataMolId}
  class={cm.cn(cm.textSize('base'), cm.fontWeight('semibold'), className)}
>
  {#if typeof children === 'function'}{@render children?.()}{:else}{children ?? ''}{/if}
</h3>
