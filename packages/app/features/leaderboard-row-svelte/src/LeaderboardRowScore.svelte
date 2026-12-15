<script lang="ts">
  import { getClassMap } from '@molecule/app-ui'

  import type { LeaderboardRowScoreProps } from './types.js'

  let { children, className, dataMolId }: LeaderboardRowScoreProps = $props()
  const cm = $derived(getClassMap())
</script>

<span data-mol-id={dataMolId} class={cm.cn(cm.textSize('sm'), cm.fontWeight('bold'), className)}>
  {#if typeof children === 'function'}{@render children?.()}{:else if children !== undefined && children !== null}{children}{/if}
</span>
