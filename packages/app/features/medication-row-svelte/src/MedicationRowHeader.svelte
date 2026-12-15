<script lang="ts">
  import { getClassMap } from '@molecule/app-ui'

  import type { MedicationRowHeaderProps } from './types.js'

  let { children, className, dataMolId }: MedicationRowHeaderProps = $props()
  const cm = $derived(getClassMap())
</script>

<header
  data-mol-id={dataMolId}
  class={cm.cn(cm.flex({ align: 'baseline', gap: 'sm', wrap: 'wrap' }), className)}
>
  {#if typeof children === 'function'}{@render children?.()}{:else if children !== undefined && children !== null}{children}{/if}
</header>
