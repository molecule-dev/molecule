<script lang="ts">
  import { getClassMap } from '@molecule/app-ui'

  import type { ImageGalleryEditorStatusProps } from './types.js'

  let { children, className, dataMolId }: ImageGalleryEditorStatusProps = $props()
  const cm = $derived(getClassMap())
</script>

<p
  class={cm.cn(cm.sp('mt', 3), cm.textSize('xs'), cm.textMuted, className)}
  data-mol-id={dataMolId}
>
  {#if typeof children === 'function'}{@render children?.()}{:else if children !== undefined && children !== null}{children}{/if}
</p>
