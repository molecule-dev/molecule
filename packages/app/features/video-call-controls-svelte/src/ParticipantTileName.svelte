<script lang="ts">
  import { getClassMap } from '@molecule/app-ui'

  import type { ParticipantTileNameProps } from './types.js'

  const BADGE_STYLE =
    'position: absolute; left: 8px; bottom: 8px; padding: 2px 6px; border-radius: 4px; font-size: 12px'

  let { children, className, dataMolId }: ParticipantTileNameProps = $props()
  const cm = $derived(getClassMap())
</script>

<div
  data-mol-id={dataMolId}
  class={cm.cn(cm.bgScrim, cm.textOnTone, className)}
  style={BADGE_STYLE}
>
  {#if typeof children === 'function'}{@render children?.()}{:else if children !== undefined && children !== null}{children}{/if}
</div>
