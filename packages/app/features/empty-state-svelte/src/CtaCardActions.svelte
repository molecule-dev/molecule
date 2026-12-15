<!--
  CtaCardActions: call-to-action wrapper for composing a `CtaCard`.
-->
<script lang="ts">
  import { getClassMap } from '@molecule/app-ui'

  import type { CtaCardActionsProps } from './types.js'

  let { children, className, dataMolId }: CtaCardActionsProps = $props()

  const cm = $derived(getClassMap())
</script>

<div data-mol-id={dataMolId} class={cm.cn(cm.sp('mt', 2), className)}>
  {#if typeof children === 'function'}{@render children?.()}{:else if children !== undefined && children !== null}{children}{/if}
</div>
