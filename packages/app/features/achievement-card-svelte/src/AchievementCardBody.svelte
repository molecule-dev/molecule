<!--
  AchievementCardBody: content column for a composed AchievementCard.
-->
<script lang="ts">
  import { getClassMap } from '@molecule/app-ui'

  import type { AchievementCardBodyProps } from './types.js'

  let { children, className, dataMolId }: AchievementCardBodyProps = $props()

  const cm = $derived(getClassMap())
</script>

<div class={cm.cn(cm.flex1, cm.stack(1), className)} data-mol-id={dataMolId}>
  {#if typeof children === 'function'}{@render children?.()}{:else if children !== undefined && children !== null}{children}{/if}
</div>
