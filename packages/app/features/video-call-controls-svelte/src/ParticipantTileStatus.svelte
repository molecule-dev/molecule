<script lang="ts">
  import { getClassMap } from '@molecule/app-ui'

  import type { ParticipantTileStatusProps } from './types.js'

  const STATUS_STYLE = 'right: 8px; bottom: 8px'

  let { children, className, dataMolId }: ParticipantTileStatusProps = $props()
  const cm = $derived(getClassMap())
</script>

<div
  data-mol-id={dataMolId}
  class={cm.cn(cm.position('absolute'), cm.flex({ align: 'center', gap: 'xs' }), className)}
  style={STATUS_STYLE}
>
  {#if typeof children === 'function'}{@render children?.()}{:else if children !== undefined && children !== null}{children}{/if}
</div>
