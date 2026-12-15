<!--
  AchievementCardStatus: status / earned-at line for a composed
  AchievementCard.
-->
<script lang="ts">
  import { getClassMap } from '@molecule/app-ui'

  import type { AchievementCardStatusProps } from './types.js'

  let { children, className, dataMolId }: AchievementCardStatusProps = $props()

  const cm = $derived(getClassMap())
</script>

<span class={cm.cn(cm.textSize('xs'), className)} data-mol-id={dataMolId}
  >{#if typeof children === 'function'}{@render children?.()}{:else if children !== undefined && children !== null}{children}{/if}</span
>
