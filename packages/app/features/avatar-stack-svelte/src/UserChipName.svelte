<!--
  UserChipName: the Svelte counterpart of `@molecule/app-avatar-stack-react`'s
  `UserChipName` — styled display-name text element for composing a `UserChip`.
-->
<script lang="ts">
  import { getClassMap } from '@molecule/app-ui'

  import type { UserChipNameProps } from './types.js'

  let { children, className, dataMolId }: UserChipNameProps = $props()

  const cm = $derived(getClassMap())
</script>

<span class={cm.cn(cm.textSize('sm'), cm.fontWeight('medium'), className)} data-mol-id={dataMolId}>
  {#if typeof children === 'function'}
    {@render children?.()}
  {:else if children !== undefined && children !== null}
    {children}
  {/if}
</span>
