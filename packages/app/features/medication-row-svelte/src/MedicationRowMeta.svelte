<script lang="ts">
  import { getClassMap } from '@molecule/app-ui'

  import type { MedicationRowMetaProps } from './types.js'

  let { children, className, dataMolId }: MedicationRowMetaProps = $props()
  const cm = $derived(getClassMap())
</script>

<div
  data-mol-id={dataMolId}
  class={cm.cn(cm.flex({ align: 'center', gap: 'sm', wrap: 'wrap' }), className)}
>
  {#if typeof children === 'function'}{@render children?.()}{:else if children !== undefined && children !== null}{children}{/if}
</div>
