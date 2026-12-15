<script lang="ts">
  import { getClassMap } from '@molecule/app-ui'

  import type { DetailPageLayoutMainProps } from './types.js'

  let { children, className, dataMolId }: DetailPageLayoutMainProps = $props()

  const cm = $derived(getClassMap())
</script>

<main data-mol-id={dataMolId} class={cm.cn(cm.flex1, className)}>
  <div class={cm.stack(4)}>
    {#if typeof children === 'function'}{@render children?.()}{:else if children !== undefined && children !== null}{children}{/if}
  </div>
</main>
