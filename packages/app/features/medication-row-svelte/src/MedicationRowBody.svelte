<script lang="ts">
  import { getClassMap } from '@molecule/app-ui'

  import type { MedicationRowBodyProps } from './types.js'

  let { children, className, dataMolId }: MedicationRowBodyProps = $props()
  const cm = $derived(getClassMap())
</script>

<div data-mol-id={dataMolId} class={cm.cn(cm.flex1, cm.stack(1), className)}>
  {#if typeof children === 'function'}{@render children?.()}{:else if children !== undefined && children !== null}{children}{/if}
</div>
