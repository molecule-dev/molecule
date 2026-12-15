<!--
  ComparisonRowDelta: delta indicator chip for ComparisonRow.
-->
<script lang="ts">
  import { getClassMap } from '@molecule/app-ui'

  import type { ComparisonRowDeltaProps } from './types.js'

  let { children, tone, className, dataMolId }: ComparisonRowDeltaProps = $props()

  const cm = $derived(getClassMap())
</script>

<span
  data-mol-id={dataMolId}
  class={cm.cn(
    cm.textSize('xs'),
    cm.fontWeight('semibold'),
    tone ? cm.textTone(tone) : undefined,
    className,
  )}
  >{#if typeof children === 'function'}{@render children?.()}{:else if children !== undefined && children !== null}{children}{/if}</span
>
