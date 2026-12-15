<script lang="ts">
  import { getClassMap } from '@molecule/app-ui'

  import type { TransactionsTableErrorProps } from './types.js'

  let { children, className, dataMolId }: TransactionsTableErrorProps = $props()
  const cm = $derived(getClassMap())
</script>

<div role="alert" data-mol-id={dataMolId} class={cm.cn(cm.sp('p', 10), cm.textCenter, className)}>
  {#if typeof children === 'function'}{@render children?.()}{:else if children !== undefined && children !== null}{children}{/if}
</div>
