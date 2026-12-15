<!--
  ListingCardSubtitle: the Svelte counterpart of
  `@molecule/app-listing-card-react`'s `ListingCardSubtitle`.
-->
<script lang="ts">
  import { getClassMap } from '@molecule/app-ui'

  import type { ListingCardSubtitleProps } from './types.js'

  let { children, className, dataMolId }: ListingCardSubtitleProps = $props()

  const cm = $derived(getClassMap())
</script>

<p data-mol-id={dataMolId} class={cm.cn(cm.textSize('sm'), className)}>
  {#if typeof children === 'function'}{@render children?.()}{:else}{children ?? ''}{/if}
</p>
