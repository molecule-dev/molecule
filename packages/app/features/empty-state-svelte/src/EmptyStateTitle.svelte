<!--
  EmptyStateTitle: heading element (`<h2>`–`<h6>`) for composing an `EmptyState`.
-->
<script lang="ts">
  import { getClassMap } from '@molecule/app-ui'

  import type { EmptyStateTitleProps } from './types.js'

  let {
    size = 'lg',
    headingLevel = 3,
    children,
    className,
    dataMolId,
  }: EmptyStateTitleProps = $props()

  const cm = $derived(getClassMap())
</script>

<svelte:element
  this={`h${headingLevel}`}
  data-mol-id={dataMolId}
  class={cm.cn(
    size === 'sm' ? cm.textSize('sm') : size === 'md' ? cm.textSize('lg') : cm.textSize('2xl'),
    size === 'sm' || size === 'md' ? cm.fontWeight('semibold') : cm.fontWeight('bold'),
    size === 'sm' || size === 'md' ? cm.sp('mb', 1) : cm.sp('mb', 2),
    className,
  )}
>
  {#if typeof children === 'function'}{@render children?.()}{:else if children !== undefined && children !== null}{children}{/if}
</svelte:element>
