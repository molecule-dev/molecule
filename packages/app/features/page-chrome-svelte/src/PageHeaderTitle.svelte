<!--
  PageHeaderTitle: heading sub-component for composing a PageHeader.
-->
<script lang="ts">
  import { getClassMap } from '@molecule/app-ui'

  import type { PageHeaderTitleProps } from './types.js'

  let { emphasis = 'normal', children, className, dataMolId }: PageHeaderTitleProps = $props()

  const cm = $derived(getClassMap())
  const titleClass = $derived(
    emphasis === 'extrabold'
      ? cm.cn(cm.textSize('4xl'), cm.fontWeight('extrabold'), className)
      : cm.cn(cm.textSize('3xl'), cm.fontWeight('bold'), className),
  )
</script>

<h1 data-mol-id={dataMolId} class={titleClass}>
  {#if typeof children === 'function'}{@render children?.()}{:else if children !== undefined && children !== null}{children}{/if}
</h1>
