<script lang="ts">
  import { getClassMap } from '@molecule/app-ui'

  import type { InboxRowPreviewProps } from './types.js'

  let { children, className, dataMolId }: InboxRowPreviewProps = $props()
  const cm = $derived(getClassMap())
</script>

<span
  data-mol-id={dataMolId}
  class={cm.cn(cm.textSize('sm'), cm.sp('ml', 2), className)}
  style:opacity="0.6"
  >{#if typeof children === 'function'}{@render children?.()}{:else if children !== undefined && children !== null}{children}{/if}</span
>
