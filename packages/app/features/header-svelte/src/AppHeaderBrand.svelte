<!--
  AppHeaderBrand: brand region for composing an AppHeader.
-->
<script lang="ts">
  import { getClassMap } from '@molecule/app-ui'

  import type { AppHeaderBrandProps } from './types.js'

  let { children, className, dataMolId }: AppHeaderBrandProps = $props()
  const cm = $derived(getClassMap())
</script>

<div class={cm.cn(cm.flex({ align: 'center', gap: 'xs' }), className)} data-mol-id={dataMolId}>
  {#if typeof children === 'function'}{@render children?.()}{:else if children !== undefined && children !== null}{children}{/if}
</div>
