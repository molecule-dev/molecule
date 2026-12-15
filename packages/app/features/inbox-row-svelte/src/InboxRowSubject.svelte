<script lang="ts">
  import { getClassMap } from '@molecule/app-ui'

  import type { InboxRowSubjectProps } from './types.js'

  let { children, className, dataMolId }: InboxRowSubjectProps = $props()
  const cm = $derived(getClassMap())
</script>

<span data-mol-id={dataMolId} class={cm.cn(cm.textSize('sm'), className)}
  >{#if typeof children === 'function'}{@render children?.()}{:else if children !== undefined && children !== null}{children}{/if}</span
>
