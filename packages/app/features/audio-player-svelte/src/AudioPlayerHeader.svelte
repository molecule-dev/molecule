<!--
  AudioPlayerHeader: header stack holding title and subtitle for a composed
  AudioPlayer.
-->
<script lang="ts">
  import { getClassMap } from '@molecule/app-ui'

  import type { AudioPlayerHeaderProps } from './types.js'

  let { children, className, dataMolId }: AudioPlayerHeaderProps = $props()

  const cm = $derived(getClassMap())
</script>

<header class={cm.cn(cm.stack(0), className)} data-mol-id={dataMolId}>
  {#if typeof children === 'function'}{@render children?.()}{:else if children !== undefined && children !== null && children !== false}{children}{/if}
</header>
