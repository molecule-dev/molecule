<script lang="ts">
  import { getContext } from 'svelte'

  import { getClassMap } from '@molecule/app-ui'

  import { jobListingRowContext, type RowContext } from './context.js'
  import type { JobListingRowLeadingProps } from './types.js'

  interface Props extends JobListingRowLeadingProps {
    tag: 'div' | 'span' | 'h3'
    baseClass: string
    prefix?: string
    aboveOverlay?: boolean
    alignStart?: boolean
  }

  let { tag, baseClass, prefix, aboveOverlay, alignStart, children, className, dataMolId }: Props =
    $props()
  const row = getContext<RowContext | undefined>(jobListingRowContext)
  const cm = $derived(getClassMap())
</script>

<svelte:element
  this={tag}
  class={cm.cn(
    baseClass,
    aboveOverlay && row?.clickable ? cm.position('relative') : undefined,
    className,
  )}
  id={tag === 'h3' && row?.clickable ? row.composedTitleId : undefined}
  data-mol-id={dataMolId}
  style={alignStart ? 'align-self: flex-start' : undefined}
  >{prefix}{#if typeof children === 'function'}{@render children?.()}{:else if children !== undefined && children !== null}{children}{/if}</svelte:element
>
