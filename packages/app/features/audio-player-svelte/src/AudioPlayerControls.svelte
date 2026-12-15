<!--
  AudioPlayerControls: playback controls row for a composed AudioPlayer.
-->
<script lang="ts">
  import { getClassMap } from '@molecule/app-ui'

  import type { AudioPlayerControlsProps } from './types.js'

  let { children, className, dataMolId }: AudioPlayerControlsProps = $props()

  const cm = $derived(getClassMap())
</script>

<div class={cm.cn(cm.flex({ align: 'center', gap: 'sm' }), className)} data-mol-id={dataMolId}>
  {#if typeof children === 'function'}{@render children?.()}{:else if children !== undefined && children !== null && children !== false}{children}{/if}
</div>
