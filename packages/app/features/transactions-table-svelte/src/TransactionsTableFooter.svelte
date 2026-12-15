<script lang="ts">
  import { getClassMap } from '@molecule/app-ui'

  import type { TransactionsTableFooterProps } from './types.js'

  let { children, className, dataMolId }: TransactionsTableFooterProps = $props()
  const cm = $derived(getClassMap())
</script>

<div data-mol-id={dataMolId} class={cm.cn(cm.sp('px', 6), cm.sp('py', 4), className)}>
  {#if typeof children === 'function'}{@render children?.()}{:else if children !== undefined && children !== null}{children}{/if}
</div>
