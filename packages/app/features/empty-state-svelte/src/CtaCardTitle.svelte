<!--
  CtaCardTitle: heading element (`<h3>`) for composing a `CtaCard`.
-->
<script lang="ts">
  import { getClassMap } from '@molecule/app-ui'

  import type { CtaCardTitleProps } from './types.js'

  let { children, className, dataMolId }: CtaCardTitleProps = $props()

  const cm = $derived(getClassMap())
</script>

<h3 data-mol-id={dataMolId} class={cm.cn(cm.textSize('xl'), cm.fontWeight('bold'), className)}>
  {#if typeof children === 'function'}{@render children?.()}{:else if children !== undefined && children !== null}{children}{/if}
</h3>
