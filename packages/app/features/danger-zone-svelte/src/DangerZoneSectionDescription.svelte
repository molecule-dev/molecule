<script lang="ts">
  import { getClassMap } from '@molecule/app-ui'

  import type { DangerZoneSectionDescriptionProps } from './types.js'

  let { children, className, dataMolId }: DangerZoneSectionDescriptionProps = $props()

  const cm = $derived(getClassMap())
</script>

<p data-mol-id={dataMolId} class={cm.cn(cm.textSize('sm'), className)}>
  {#if typeof children === 'function'}{@render children?.()}{:else if children !== undefined && children !== null}{children}{/if}
</p>
