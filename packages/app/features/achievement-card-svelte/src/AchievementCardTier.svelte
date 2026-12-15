<!--
  AchievementCardTier: tier / rarity label for a composed AchievementCard.
-->
<script lang="ts">
  import { getClassMap } from '@molecule/app-ui'

  import type { AchievementCardTierProps } from './types.js'

  let { children, className, dataMolId }: AchievementCardTierProps = $props()

  const cm = $derived(getClassMap())
</script>

<span class={cm.cn(cm.textSize('xs'), cm.fontWeight('semibold'), className)} data-mol-id={dataMolId}
  >{#if typeof children === 'function'}{@render children?.()}{:else if children !== undefined && children !== null}{children}{/if}</span
>
