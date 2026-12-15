<!--
  HeroSectionMedia: media column sub-component for composing a HeroSection.
-->
<script lang="ts">
  import { getClassMap } from '@molecule/app-ui'

  import type { HeroSectionMediaProps } from './types.js'

  let { children, className, dataMolId }: HeroSectionMediaProps = $props()

  const cm = $derived(getClassMap())
</script>

<div data-mol-id={dataMolId} class={cm.cn(cm.shrink0, className)}>
  {#if typeof children === 'function'}{@render children?.()}{:else if children !== undefined && children !== null}{children}{/if}
</div>
