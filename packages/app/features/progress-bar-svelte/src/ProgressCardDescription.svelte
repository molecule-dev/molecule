<script lang="ts">
  import { getClassMap } from '@molecule/app-ui'

  import type { ProgressCardDescriptionProps } from './types.js'

  let { id, children, className, dataMolId }: ProgressCardDescriptionProps = $props()
  const cm = $derived(getClassMap())
</script>

<p {id} class={cm.cn(cm.textSize('sm'), className)} data-mol-id={dataMolId}>
  {#if typeof children === 'function'}{@render children?.()}{:else if children !== undefined && children !== null}{children}{/if}
</p>
