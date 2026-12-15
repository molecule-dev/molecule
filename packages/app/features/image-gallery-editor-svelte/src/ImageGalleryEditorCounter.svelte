<script lang="ts">
  import { getClassMap } from '@molecule/app-ui'

  import type { ImageGalleryEditorCounterProps } from './types.js'

  let { children, className, dataMolId }: ImageGalleryEditorCounterProps = $props()
  const cm = $derived(getClassMap())
</script>

<span
  class={cm.cn(
    cm.textSize('xs'),
    cm.fontWeight('bold'),
    cm.textMuted,
    cm.uppercase,
    cm.trackingWide,
    className,
  )}
  data-mol-id={dataMolId}
  >{#if typeof children === 'function'}{@render children?.()}{:else if children !== undefined && children !== null}{children}{/if}</span
>
