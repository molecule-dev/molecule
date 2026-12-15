<!--
  PageHeaderHeading: icon + title group sub-component for composing a PageHeaderRow.
-->
<script lang="ts">
  import { getClassMap } from '@molecule/app-ui'

  import type { PageHeaderHeadingProps } from './types.js'

  let { children, className, dataMolId }: PageHeaderHeadingProps = $props()

  const cm = $derived(getClassMap())
</script>

<div data-mol-id={dataMolId} class={cm.cn(cm.flex({ align: 'center', gap: 'sm' }), className)}>
  {#if typeof children === 'function'}{@render children?.()}{:else if children !== undefined && children !== null}{children}{/if}
</div>
