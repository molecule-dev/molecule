<!--
  EditorLayoutCanvas: main editing canvas region (`<main>`) for composing an `EditorLayout`.
-->
<script lang="ts">
  import { getClassMap } from '@molecule/app-ui'

  import type { EditorLayoutCanvasProps } from './types.js'

  let { children, className, dataMolId }: EditorLayoutCanvasProps = $props()

  const cm = $derived(getClassMap())
</script>

<main data-mol-id={dataMolId} class={cm.cn(cm.flex1, className)}>
  {#if typeof children === 'function'}{@render children?.()}{:else if children !== undefined && children !== null}{children}{/if}
</main>
