<script lang="ts">
  import { getClassMap } from '@molecule/app-ui'

  import type { LeaderboardListActionsProps } from './types.js'

  let { children, className, dataMolId }: LeaderboardListActionsProps = $props()
  const cm = $derived(getClassMap())
</script>

<div class={cm.cn(className)} data-mol-id={dataMolId}>
  {@render children?.()}
</div>
