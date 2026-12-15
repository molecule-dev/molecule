<!-- Heading and actions row for a composed InfoCard. -->
<script lang="ts">
  import { getClassMap } from '@molecule/app-ui'

  import type { InfoCardHeaderProps } from './types.js'

  let { children, className, dataMolId }: InfoCardHeaderProps = $props()
  const cm = $derived(getClassMap())
</script>

<header
  class={cm.cn(cm.flex({ justify: 'between', align: 'center', gap: 'sm' }), className)}
  data-mol-id={dataMolId}
>
  {#if typeof children === 'function'}{@render children?.()}{:else if children != null}{children}{/if}
</header>
