<script lang="ts">
  import { getClassMap } from '@molecule/app-ui'

  import type { WikiPageHeaderTagsProps } from './types.js'

  let { children, className, dataMolId }: WikiPageHeaderTagsProps = $props()

  const cm = $derived(getClassMap())
</script>

<span data-mol-id={dataMolId} class={cm.cn(cm.flex({ align: 'center', gap: 'xs' }), className)}>
  {#if typeof children === 'function'}{@render children?.()}{:else if children !== undefined && children !== null}{children}{/if}
</span>
