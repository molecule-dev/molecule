<!--
  AppHeaderActions: right-side actions cluster for composing an AppHeader.
-->
<script lang="ts">
  import { getClassMap } from '@molecule/app-ui'

  import type { AppHeaderActionsProps } from './types.js'

  let { children, className, dataMolId }: AppHeaderActionsProps = $props()
  const cm = $derived(getClassMap())
</script>

<div class={cm.cn(cm.flex({ align: 'center', gap: 'sm' }), className)} data-mol-id={dataMolId}>
  {#if typeof children === 'function'}{@render children?.()}{:else if children !== undefined && children !== null}{children}{/if}
</div>
