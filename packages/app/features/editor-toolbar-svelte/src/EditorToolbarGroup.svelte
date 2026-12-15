<!--
  EditorToolbarGroup: horizontal cluster for composing an `EditorToolbar`'s leading/title/badge items.
-->
<script lang="ts">
  import { getClassMap } from '@molecule/app-ui'

  import type { EditorToolbarGroupProps } from './types.js'

  let { children, className, dataMolId }: EditorToolbarGroupProps = $props()

  const cm = $derived(getClassMap())
</script>

<div data-mol-id={dataMolId} class={cm.cn(cm.flex({ align: 'center', gap: 'sm' }), className)}>
  {#if typeof children === 'function'}{@render children?.()}{:else if children !== undefined && children !== null}{children}{/if}
</div>
