<script lang="ts">
  import { getClassMap } from '@molecule/app-ui'

  import type { ImageGalleryEditorDropZoneTitleProps } from './types.js'

  let { children, className, dataMolId }: ImageGalleryEditorDropZoneTitleProps = $props()
  const cm = $derived(getClassMap())
</script>

<p class={cm.cn(cm.fontWeight('bold'), className)} data-mol-id={dataMolId}>
  {#if typeof children === 'function'}{@render children?.()}{:else if children !== undefined && children !== null}{children}{/if}
</p>
