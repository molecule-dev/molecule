<!--
  AchievementCardHeader: header row holding title and tier for a composed
  AchievementCard.
-->
<script lang="ts">
  import { getClassMap } from '@molecule/app-ui'

  import type { AchievementCardHeaderProps } from './types.js'

  let { children, className, dataMolId }: AchievementCardHeaderProps = $props()

  const cm = $derived(getClassMap())
</script>

<header class={cm.cn(cm.flex({ align: 'baseline', gap: 'sm' }), className)} data-mol-id={dataMolId}>
  {#if typeof children === 'function'}{@render children?.()}{:else if children !== undefined && children !== null}{children}{/if}
</header>
