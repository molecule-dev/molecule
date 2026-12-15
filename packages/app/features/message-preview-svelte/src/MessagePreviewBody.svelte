<script lang="ts">
  import { getClassMap } from '@molecule/app-ui'

  import type { MessagePreviewBodyProps } from './types.js'

  let { children, className, dataMolId }: MessagePreviewBodyProps = $props()
  const cm = $derived(getClassMap())
</script>

<div
  data-mol-id={dataMolId}
  class={cm.cn(cm.flex({ direction: 'col', gap: 1 }), cm.flex1, cm.minW(0), className)}
>
  {#if typeof children === 'function'}{@render children?.()}{:else if children !== undefined && children !== null}{children}{/if}
</div>
