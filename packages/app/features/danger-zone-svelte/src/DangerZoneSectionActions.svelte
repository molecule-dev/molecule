<script lang="ts">
  import { getClassMap } from '@molecule/app-ui'

  import type { DangerZoneSectionActionsProps } from './types.js'

  let { children, className, dataMolId }: DangerZoneSectionActionsProps = $props()

  const cm = $derived(getClassMap())
</script>

<div data-mol-id={dataMolId} class={cm.cn(cm.flex({ justify: 'end' }), className)}>
  {#if typeof children === 'function'}{@render children?.()}{:else if children !== undefined && children !== null}{children}{/if}
</div>
