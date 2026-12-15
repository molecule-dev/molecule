<!--
  UserChipSubtitle: the Svelte counterpart of `@molecule/app-avatar-stack-react`'s
  `UserChipSubtitle` — styled secondary line (role / email / handle) for
  composing a `UserChip`.
-->
<script lang="ts">
  import { getClassMap } from '@molecule/app-ui'

  import type { UserChipSubtitleProps } from './types.js'

  let { children, className, dataMolId }: UserChipSubtitleProps = $props()

  const cm = $derived(getClassMap())
</script>

<span class={cm.cn(cm.textSize('xs'), className)} data-mol-id={dataMolId}>
  {#if typeof children === 'function'}
    {@render children?.()}
  {:else if children !== undefined && children !== null}
    {children}
  {/if}
</span>
