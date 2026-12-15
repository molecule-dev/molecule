<script lang="ts">
  import { getClassMap } from '@molecule/app-ui'

  import type { LeaderboardListBodyProps } from './types.js'

  let { children, className, dataMolId }: LeaderboardListBodyProps = $props()
  const cm = $derived(getClassMap())
</script>

<div class={cm.cn(cm.stack(1), className)} data-mol-id={dataMolId}>
  {@render children?.()}
</div>
