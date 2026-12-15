<!--
  CtaCardEyebrow: eyebrow label for composing a `CtaCard`.
-->
<script lang="ts">
  import { getClassMap } from '@molecule/app-ui'

  import type { CtaCardEyebrowProps } from './types.js'

  let { children, className, dataMolId }: CtaCardEyebrowProps = $props()

  const cm = $derived(getClassMap())
</script>

<div data-mol-id={dataMolId} class={cm.cn(cm.textSize('xs'), cm.fontWeight('semibold'), className)}>
  {#if typeof children === 'function'}{@render children?.()}{:else if children !== undefined && children !== null}{children}{/if}
</div>
