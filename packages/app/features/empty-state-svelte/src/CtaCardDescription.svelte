<!--
  CtaCardDescription: description paragraph for composing a `CtaCard`.
-->
<script lang="ts">
  import { getClassMap } from '@molecule/app-ui'

  import type { CtaCardDescriptionProps } from './types.js'

  let { children, className, dataMolId }: CtaCardDescriptionProps = $props()

  const cm = $derived(getClassMap())
</script>

<p data-mol-id={dataMolId} class={className ? cm.cn(className) : undefined}>
  {#if typeof children === 'function'}{@render children?.()}{:else if children !== undefined && children !== null}{children}{/if}
</p>
