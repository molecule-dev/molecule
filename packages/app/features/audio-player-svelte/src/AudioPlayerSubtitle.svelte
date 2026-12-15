<!--
  AudioPlayerSubtitle: subtitle / artist text for a composed AudioPlayer.
-->
<script lang="ts">
  import { getClassMap } from '@molecule/app-ui'

  import type { AudioPlayerSubtitleProps } from './types.js'

  let { children, className, dataMolId }: AudioPlayerSubtitleProps = $props()

  const cm = $derived(getClassMap())
</script>

<span class={cm.cn(cm.textSize('xs'), className)} data-mol-id={dataMolId}
  >{#if typeof children === 'function'}{@render children?.()}{:else if children !== undefined && children !== null && children !== false}{children}{/if}</span
>
