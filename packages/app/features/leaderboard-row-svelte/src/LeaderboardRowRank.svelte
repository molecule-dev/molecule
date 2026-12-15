<script lang="ts">
  import { getClassMap } from '@molecule/app-ui'

  import type { LeaderboardRowRankProps } from './types.js'

  let { children, className, dataMolId }: LeaderboardRowRankProps = $props()
  const cm = $derived(getClassMap())
</script>

<span
  data-mol-id={dataMolId}
  class={cm.cn(cm.shrink0, cm.fontWeight('bold'), cm.textCenter, className)}
  style:min-width="32px"
>
  {#if typeof children === 'function'}{@render children?.()}{:else if children !== undefined && children !== null}{children}{/if}
</span>
