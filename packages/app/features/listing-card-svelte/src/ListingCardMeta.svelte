<!--
  ListingCardMeta: the Svelte counterpart of
  `@molecule/app-listing-card-react`'s `ListingCardMeta`.
-->
<script lang="ts">
  import { getClassMap } from '@molecule/app-ui'

  import type { ListingCardMetaProps } from './types.js'

  let { children, className, dataMolId }: ListingCardMetaProps = $props()

  const cm = $derived(getClassMap())
</script>

<div
  data-mol-id={dataMolId}
  class={cm.cn(cm.flex({ align: 'center', gap: 'sm', wrap: 'wrap' }), className)}
>
  {#if typeof children === 'function'}{@render children?.()}{:else}{children ?? ''}{/if}
</div>
