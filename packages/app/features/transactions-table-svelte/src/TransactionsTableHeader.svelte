<script lang="ts">
  import { getClassMap } from '@molecule/app-ui'

  import type { TransactionsTableHeaderProps } from './types.js'

  let { children, className, dataMolId }: TransactionsTableHeaderProps = $props()
  const cm = $derived(getClassMap())
</script>

<div
  data-mol-id={dataMolId}
  class={cm.cn(
    cm.sp('px', 6),
    cm.sp('py', 4),
    cm.flex({ align: 'center', justify: 'between', gap: 'sm' }),
    className,
  )}
>
  {#if typeof children === 'function'}{@render children?.()}{:else if children !== undefined && children !== null}{children}{/if}
</div>
