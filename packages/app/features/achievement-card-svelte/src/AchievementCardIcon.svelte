<!--
  AchievementCardIcon: icon / illustration container for a composed
  AchievementCard.
-->
<script lang="ts">
  import { getClassMap } from '@molecule/app-ui'

  import type { AchievementCardIconProps } from './types.js'

  let { children, className, dataMolId }: AchievementCardIconProps = $props()

  const cm = $derived(getClassMap())
</script>

<div class={cm.cn(cm.shrink0, className)} style="font-size: 36px" data-mol-id={dataMolId}>
  {#if typeof children === 'function'}{@render children?.()}{:else if children !== undefined && children !== null}{children}{/if}
</div>
