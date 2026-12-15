<script lang="ts">
  import { getClassMap } from '@molecule/app-ui'

  import type { DangerZoneSectionTitleProps } from './types.js'

  let { children, className, dataMolId }: DangerZoneSectionTitleProps = $props()

  const cm = $derived(getClassMap())
</script>

<h3
  data-mol-id={dataMolId}
  class={cm.cn(cm.textSize('base'), cm.fontWeight('semibold'), className)}
>
  {#if typeof children === 'function'}{@render children?.()}{:else if children !== undefined && children !== null}{children}{/if}
</h3>
