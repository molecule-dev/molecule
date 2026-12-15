<script lang="ts">
  import { getClassMap } from '@molecule/app-ui'

  import type { MedicationRowNameProps } from './types.js'

  let { children, className, dataMolId }: MedicationRowNameProps = $props()
  const cm = $derived(getClassMap())
</script>

<h3 data-mol-id={dataMolId} class={cm.cn(cm.textSize('base'), cm.fontWeight('bold'), className)}>
  {#if typeof children === 'function'}{@render children?.()}{:else if children !== undefined && children !== null}{children}{/if}
</h3>
