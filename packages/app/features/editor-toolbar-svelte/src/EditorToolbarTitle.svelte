<!--
  EditorToolbarTitle: document title heading (`<h1>`) for composing an `EditorToolbar`.
-->
<script lang="ts">
  import { getClassMap } from '@molecule/app-ui'

  import type { EditorToolbarTitleProps } from './types.js'

  let { children, className, dataMolId }: EditorToolbarTitleProps = $props()

  const cm = $derived(getClassMap())
</script>

<h1
  data-mol-id={dataMolId}
  class={cm.cn(cm.textSize('base'), cm.fontWeight('semibold'), className)}
>
  {#if typeof children === 'function'}{@render children?.()}{:else if children !== undefined && children !== null}{children}{/if}
</h1>
