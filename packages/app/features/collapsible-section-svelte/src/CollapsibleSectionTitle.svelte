<!--
  CollapsibleSectionTitle: section title heading for CollapsibleSection.
-->
<script lang="ts">
  import { getClassMap } from '@molecule/app-ui'

  import type { CollapsibleSectionTitleProps } from './types.js'

  let { children, className, dataMolId }: CollapsibleSectionTitleProps = $props()

  const cm = $derived(getClassMap())
</script>

<h3 data-mol-id={dataMolId} class={cm.cn(cm.textSize('sm'), cm.fontWeight('semibold'), className)}>
  {#if typeof children === 'function'}{@render children?.()}{:else if children !== undefined && children !== null}{children}{/if}
</h3>
