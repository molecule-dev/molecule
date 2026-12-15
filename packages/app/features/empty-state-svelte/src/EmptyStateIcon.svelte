<!--
  EmptyStateIcon: circular icon badge for composing an `EmptyState`.
-->
<script lang="ts">
  import { getClassMap } from '@molecule/app-ui'

  import type { EmptyStateIconProps } from './types.js'

  let { size = 'lg', children, className, dataMolId }: EmptyStateIconProps = $props()

  const cm = $derived(getClassMap())
</script>

<div
  data-mol-id={dataMolId}
  class={cm.cn(
    size === 'sm' ? cm.w(8) : size === 'md' ? cm.w(12) : cm.w(20),
    size === 'sm' ? cm.h(8) : size === 'md' ? cm.h(12) : cm.h(20),
    cm.roundedFull,
    cm.flex({ align: 'center', justify: 'center' }),
    size === 'sm' ? cm.sp('mb', 2) : size === 'md' ? cm.sp('mb', 4) : cm.sp('mb', 6),
    className,
  )}
>
  {#if typeof children === 'function'}{@render children?.()}{:else if children !== undefined && children !== null}{children}{/if}
</div>
