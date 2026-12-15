<!--
  EmptyStateDescription: supporting description paragraph for composing an `EmptyState`.
-->
<script lang="ts">
  import { getClassMap } from '@molecule/app-ui'

  import type { EmptyStateDescriptionProps } from './types.js'

  let { children, className, dataMolId }: EmptyStateDescriptionProps = $props()

  const cm = $derived(getClassMap())
</script>

<p data-mol-id={dataMolId} class={cm.cn(cm.maxW('md'), className)}>
  {#if typeof children === 'function'}{@render children?.()}{:else if children !== undefined && children !== null}{children}{/if}
</p>
