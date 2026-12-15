<!--
  EditorLayoutBody: flex row body container for composing an `EditorLayout`'s canvas and side panel.
-->
<script lang="ts">
  import { getClassMap } from '@molecule/app-ui'

  import type { EditorLayoutBodyProps } from './types.js'

  let { children, className, dataMolId }: EditorLayoutBodyProps = $props()

  const cm = $derived(getClassMap())
</script>

<div data-mol-id={dataMolId} class={cm.cn(cm.flex({ align: 'stretch' }), cm.flex1, className)}>
  {#if typeof children === 'function'}{@render children?.()}{:else if children !== undefined && children !== null}{children}{/if}
</div>
