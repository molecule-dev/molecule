<!--
  CollapsibleSectionHeader: header row container for CollapsibleSection.
-->
<script lang="ts">
  import { getClassMap } from '@molecule/app-ui'

  import type { CollapsibleSectionHeaderProps } from './types.js'

  let { children, className, dataMolId }: CollapsibleSectionHeaderProps = $props()

  const cm = $derived(getClassMap())
</script>

<div
  data-mol-id={dataMolId}
  class={cm.cn(
    cm.flex({ align: 'center', justify: 'between', gap: 'sm' }),
    cm.w('full'),
    cm.textSize('sm'),
    cm.fontWeight('semibold'),
    className,
  )}
>
  {#if typeof children === 'function'}{@render children?.()}{:else if children !== undefined && children !== null}{children}{/if}
</div>
