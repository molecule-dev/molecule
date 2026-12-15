<script lang="ts">
  import { getClassMap } from '@molecule/app-ui'

  import type { InboxRowTimestampProps } from './types.js'

  let { children, className, dataMolId }: InboxRowTimestampProps = $props()
  const cm = $derived(getClassMap())
</script>

<span data-mol-id={dataMolId} class={cm.cn(cm.textSize('xs'), cm.shrink0, className)}
  >{#if typeof children === 'function'}{@render children?.()}{:else if children !== undefined && children !== null}{children}{/if}</span
>
