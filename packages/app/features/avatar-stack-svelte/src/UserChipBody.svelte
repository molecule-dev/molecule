<!--
  UserChipBody: the Svelte counterpart of `@molecule/app-avatar-stack-react`'s
  `UserChipBody` — stacked text column (name + optional subtitle) inside a
  composed `UserChip`.
-->
<script lang="ts">
  import { getClassMap } from '@molecule/app-ui'

  import type { UserChipBodyProps } from './types.js'

  let { children, className, dataMolId }: UserChipBodyProps = $props()

  const cm = $derived(getClassMap())
</script>

<div class={cm.cn(cm.flex1, cm.stack(0), className)} data-mol-id={dataMolId}>
  {#if typeof children === 'function'}
    {@render children?.()}
  {:else if children !== undefined && children !== null}
    {children}
  {/if}
</div>
