<script lang="ts">
  import { getClassMap } from '@molecule/app-ui'

  import type { MedicationRowActionsProps } from './types.js'

  let { children, className, dataMolId }: MedicationRowActionsProps = $props()
  const cm = $derived(getClassMap())
</script>

<div data-mol-id={dataMolId} class={cm.cn(cm.shrink0, className)}>
  {#if typeof children === 'function'}{@render children?.()}{:else if children !== undefined && children !== null}{children}{/if}
</div>
