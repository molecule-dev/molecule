<!--
  PageHeaderSubtitle: subheading paragraph sub-component for composing a PageHeader.
-->
<script lang="ts">
  import { getClassMap } from '@molecule/app-ui'

  import type { PageHeaderSubtitleProps } from './types.js'

  let { children, className, dataMolId }: PageHeaderSubtitleProps = $props()

  const cm = $derived(getClassMap())
</script>

<p data-mol-id={dataMolId} class={cm.cn(cm.textSize('base'), className)}>
  {#if typeof children === 'function'}{@render children?.()}{:else if children !== undefined && children !== null}{children}{/if}
</p>
