<!--
  EditorLayoutTopBar: sticky top-bar region for composing an `EditorLayout`.
-->
<script lang="ts">
  import { getClassMap } from '@molecule/app-ui'

  import type { EditorLayoutTopBarProps } from './types.js'

  let { children, className, dataMolId }: EditorLayoutTopBarProps = $props()

  const cm = $derived(getClassMap())
</script>

<div
  data-mol-id={dataMolId}
  class={className ? cm.cn(className) : undefined}
  style="position: sticky; top: 0px; z-index: 10"
>
  {#if typeof children === 'function'}{@render children?.()}{:else if children !== undefined && children !== null}{children}{/if}
</div>
