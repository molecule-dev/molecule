<script lang="ts">
  import { getClassMap } from '@molecule/app-ui'

  import type { ImageGalleryEditorHeaderProps } from './types.js'

  let { children, className, dataMolId }: ImageGalleryEditorHeaderProps = $props()
  const cm = $derived(getClassMap())
</script>

<div
  class={cm.cn(cm.flex({ align: 'end', justify: 'between' }), cm.sp('mb', 6), className)}
  data-mol-id={dataMolId}
>
  {#if typeof children === 'function'}{@render children?.()}{:else if children !== undefined && children !== null}{children}{/if}
</div>
