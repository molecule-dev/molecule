<script lang="ts">
  import { getClassMap } from '@molecule/app-ui'

  import type { QuizCardQuestionProps } from './types.js'

  let { children, className, dataMolId }: QuizCardQuestionProps = $props()
  const cm = $derived(getClassMap())
</script>

<h2 class={cm.cn(cm.textSize('lg'), cm.fontWeight('bold'), className)} data-mol-id={dataMolId}>
  {#if typeof children === 'function'}{@render children?.()}{:else if children !== undefined && children !== null}{children}{/if}
</h2>
