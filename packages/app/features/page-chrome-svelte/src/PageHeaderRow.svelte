<!--
  PageHeaderRow: two-column main row sub-component for composing a PageHeader.
-->
<script lang="ts">
  import { getClassMap } from '@molecule/app-ui'

  import type { PageHeaderRowProps } from './types.js'

  let { children, className, dataMolId }: PageHeaderRowProps = $props()

  const cm = $derived(getClassMap())
</script>

<div
  data-mol-id={dataMolId}
  class={cm.cn(cm.flex({ justify: 'between', align: 'start', gap: 'md' }), className)}
>
  {#if typeof children === 'function'}{@render children?.()}{:else if children !== undefined && children !== null}{children}{/if}
</div>
