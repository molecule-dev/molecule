<script lang="ts">
  import { getClassMap } from '@molecule/app-ui'

  import type { LeaderboardListTitleProps } from './types.js'

  let { children, className, dataMolId }: LeaderboardListTitleProps = $props()
  const cm = $derived(getClassMap())
</script>

<h3 class={cm.cn(cm.textSize('sm'), cm.fontWeight('semibold'), className)} data-mol-id={dataMolId}>
  {@render children?.()}
</h3>
