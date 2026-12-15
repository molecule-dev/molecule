<script lang="ts">
  import { getClassMap } from '@molecule/app-ui'

  import type { MessagePreviewNameProps } from './types.js'

  let { children, className, dataMolId }: MessagePreviewNameProps = $props()
  const cm = $derived(getClassMap())
</script>

<span
  data-mol-id={dataMolId}
  class={cm.cn(cm.textSize('sm'), cm.fontWeight('semibold'), cm.messagePreviewName, className)}
  >{#if typeof children === 'function'}{@render children?.()}{:else if children !== undefined && children !== null}{children}{/if}</span
>
