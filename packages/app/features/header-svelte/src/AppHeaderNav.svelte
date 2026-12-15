<!--
  AppHeaderNav: navigation landmark region for composing an AppHeader.
-->
<script lang="ts">
  import { getClassMap } from '@molecule/app-ui'

  import type { AppHeaderNavProps } from './types.js'

  let { children, className, dataMolId }: AppHeaderNavProps = $props()
  const cm = $derived(getClassMap())
</script>

<nav class={cm.cn(cm.flex({ align: 'center', gap: 'sm' }), className)} data-mol-id={dataMolId}>
  {#if typeof children === 'function'}{@render children?.()}{:else if children !== undefined && children !== null}{children}{/if}
</nav>
