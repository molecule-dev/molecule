<!--
  AudioPlayerVisualizer: waveform / visualizer container for a composed
  AudioPlayer.
-->
<script lang="ts">
  import { getClassMap } from '@molecule/app-ui'

  import type { AudioPlayerVisualizerProps } from './types.js'

  let { children, className, dataMolId }: AudioPlayerVisualizerProps = $props()

  const cm = $derived(getClassMap())
</script>

<div class={cm.cn(cm.w('full'), className)} data-mol-id={dataMolId}>
  {#if typeof children === 'function'}{@render children?.()}{:else if children !== undefined && children !== null && children !== false}{children}{/if}
</div>
