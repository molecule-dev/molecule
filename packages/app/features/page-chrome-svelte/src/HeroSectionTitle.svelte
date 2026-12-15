<!--
  HeroSectionTitle: headline sub-component for composing a HeroSection.
-->
<script lang="ts">
  import { getClassMap } from '@molecule/app-ui'

  import type { HeroSectionTitleProps } from './types.js'

  let { children, className, dataMolId }: HeroSectionTitleProps = $props()

  const cm = $derived(getClassMap())
</script>

<h1 data-mol-id={dataMolId} class={cm.cn(cm.textSize('4xl'), cm.fontWeight('bold'), className)}>
  {#if typeof children === 'function'}{@render children?.()}{:else if children !== undefined && children !== null}{children}{/if}
</h1>
