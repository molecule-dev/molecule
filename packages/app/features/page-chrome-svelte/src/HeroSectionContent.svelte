<!--
  HeroSectionContent: text column wrapper sub-component for composing a HeroSection.
-->
<script lang="ts">
  import { getClassMap } from '@molecule/app-ui'

  import type { HeroSectionContentProps } from './types.js'

  let { align = 'start', children, className, dataMolId }: HeroSectionContentProps = $props()

  const cm = $derived(getClassMap())
</script>

<div
  data-mol-id={dataMolId}
  class={cm.cn(cm.stack(4), cm.flex1, align === 'center' ? cm.textCenter : undefined, className)}
>
  {#if typeof children === 'function'}{@render children?.()}{:else if children !== undefined && children !== null}{children}{/if}
</div>
