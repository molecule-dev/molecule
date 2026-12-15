<!--
  EditorLayoutSidePanel: collapsible side-panel region (`<aside>`) for composing an `EditorLayout`.
-->
<script lang="ts">
  import { getClassMap } from '@molecule/app-ui'

  import type { EditorLayoutSidePanelProps } from './types.js'

  let { children, className, dataMolId }: EditorLayoutSidePanelProps = $props()

  const cm = $derived(getClassMap())
</script>

<aside data-mol-id={dataMolId} class={cm.cn(cm.shrink0, className)}>
  {#if typeof children === 'function'}{@render children?.()}{:else if children !== undefined && children !== null}{children}{/if}
</aside>
