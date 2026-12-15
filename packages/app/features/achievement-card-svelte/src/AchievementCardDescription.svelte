<!--
  AchievementCardDescription: description paragraph for a composed
  AchievementCard.
-->
<script lang="ts">
  import { getClassMap } from '@molecule/app-ui'

  import type { AchievementCardDescriptionProps } from './types.js'

  let { children, className, dataMolId }: AchievementCardDescriptionProps = $props()

  const cm = $derived(getClassMap())
</script>

<p class={cm.cn(cm.textSize('sm'), className)} data-mol-id={dataMolId}>
  {#if typeof children === 'function'}{@render children?.()}{:else if children !== undefined && children !== null}{children}{/if}
</p>
