<script lang="ts">
  import { getClassMap } from '@molecule/app-ui'

  import type { QuizCardProgressProps } from './types.js'

  let { children, className, dataMolId }: QuizCardProgressProps = $props()
  const cm = $derived(getClassMap())
</script>

<span
  class={cm.cn(cm.textSize('xs'), cm.fontWeight('semibold'), className)}
  data-mol-id={dataMolId}
>
  {#if typeof children === 'function'}{@render children?.()}{:else if children !== undefined && children !== null}{children}{/if}
</span>
