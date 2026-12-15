<!--
  HeroSectionEyebrow: eyebrow line sub-component for composing a HeroSection.
-->
<script lang="ts">
  import { getClassMap } from '@molecule/app-ui'

  import type { HeroSectionEyebrowProps } from './types.js'

  let { children, className, dataMolId }: HeroSectionEyebrowProps = $props()

  const cm = $derived(getClassMap())
</script>

<div data-mol-id={dataMolId} class={cm.cn(cm.textSize('sm'), cm.fontWeight('semibold'), className)}>
  {#if typeof children === 'function'}{@render children?.()}{:else if children !== undefined && children !== null}{children}{/if}
</div>
