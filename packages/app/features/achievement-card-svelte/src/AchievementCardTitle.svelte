<!--
  AchievementCardTitle: title heading for a composed AchievementCard.
-->
<script lang="ts">
  import { getClassMap } from '@molecule/app-ui'

  import type { AchievementCardTitleProps } from './types.js'

  let { children, className, dataMolId }: AchievementCardTitleProps = $props()

  const cm = $derived(getClassMap())
</script>

<h3 class={cm.cn(cm.textSize('base'), cm.fontWeight('bold'), className)} data-mol-id={dataMolId}>
  {#if typeof children === 'function'}{@render children?.()}{:else if children !== undefined && children !== null}{children}{/if}
</h3>
