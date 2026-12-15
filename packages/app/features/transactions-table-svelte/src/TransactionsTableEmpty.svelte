<script lang="ts">
  import { getClassMap } from '@molecule/app-ui'

  import type { TransactionsTableEmptyProps } from './types.js'

  let { children, className, dataMolId }: TransactionsTableEmptyProps = $props()
  const cm = $derived(getClassMap())
</script>

<div data-mol-id={dataMolId} class={cm.cn(cm.sp('p', 12), cm.textCenter, cm.stack(4), className)}>
  {#if typeof children === 'function'}{@render children?.()}{:else if children !== undefined && children !== null}{children}{/if}
</div>
