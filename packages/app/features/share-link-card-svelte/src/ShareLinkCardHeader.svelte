<!-- Header container for ShareLinkCard title and description. -->
<script lang="ts">
  import { getClassMap } from '@molecule/app-ui'

  import type { ShareLinkCardHeaderProps } from './types.js'

  let { children, className, dataMolId }: ShareLinkCardHeaderProps = $props()

  const cm = $derived(getClassMap())
</script>

<header class={cm.cn(cm.stack(1), className)} data-mol-id={dataMolId}>
  {#if typeof children === 'function'}{@render children?.()}{:else if children != null}{children}{/if}
</header>
