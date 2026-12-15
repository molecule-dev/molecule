<script lang="ts">
  import { getClassMap } from '@molecule/app-ui'

  import type { ParticipantTileMediaProps } from './types.js'

  let { children, className, dataMolId }: ParticipantTileMediaProps = $props()
  const cm = $derived(getClassMap())
</script>

<div
  data-mol-id={dataMolId}
  class={cm.cn(
    cm.position('absolute'),
    cm.inset0,
    cm.flex({ align: 'center', justify: 'center' }),
    className,
  )}
>
  {#if typeof children === 'function'}{@render children?.()}{:else if children !== undefined && children !== null}{children}{/if}
</div>
