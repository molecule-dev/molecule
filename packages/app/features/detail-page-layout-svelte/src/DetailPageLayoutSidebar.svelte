<script lang="ts">
  import { getClassMap } from '@molecule/app-ui'

  import type { DetailPageLayoutSidebarProps } from './types.js'

  const SIDEBAR_WIDTH = { sm: 64, md: 80, lg: 96 } as const

  let { children, width = 'md', className, dataMolId }: DetailPageLayoutSidebarProps = $props()

  const cm = $derived(getClassMap())
  const sidebarStyle = $derived(`flex-basis: ${SIDEBAR_WIDTH[width] * 4}px; flex-shrink: 0`)
</script>

<aside
  data-mol-id={dataMolId}
  class={className ? cm.cn(className) : undefined}
  style={sidebarStyle}
>
  {#if typeof children === 'function'}{@render children?.()}{:else if children !== undefined && children !== null}{children}{/if}
</aside>
