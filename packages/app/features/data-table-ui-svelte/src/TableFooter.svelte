<!--
  TableFooter: the Svelte counterpart of `@molecule/app-data-table-ui-react`'s
  `TableFooter` — the bar below a table with a left summary and a right
  pagination slot. Same props (React names), same DOM for the same input.
-->
<script lang="ts">
  import { ContentOrElse } from '@molecule/app-svelte'
  import { getClassMap } from '@molecule/app-ui'

  import type { ReactNodeProp } from './node-prop.js'
  import type { TableFooterProps } from './types.js'

  let { left, right, children, className }: TableFooterProps = $props()

  const cm = $derived(getClassMap())
  let childrenPresent = $state<boolean | undefined>(undefined)
  const hasLegacy = $derived(
    (left !== undefined && left !== null && left !== '') ||
      (right !== undefined && right !== null && right !== ''),
  )
  const showLegacy = $derived(
    hasLegacy ||
      children === undefined ||
      children === null ||
      children === '' ||
      childrenPresent === false,
  )
</script>

{#snippet node(value: ReactNodeProp | undefined)}
  {#if typeof value === 'function'}{@render value?.()}{:else if value !== undefined && value !== ''}{value}{/if}
{/snippet}

<div
  class={cm.cn(
    cm.flex({ justify: 'between', align: 'center', gap: 'sm', wrap: 'wrap' }),
    cm.sp('pt', 3),
    className,
  )}
>
  {#if showLegacy}
    <div>{@render node(left)}</div>
    <div>{@render node(right)}</div>
  {/if}
  {#if typeof children === 'function'}
    <ContentOrElse bind:present={childrenPresent}>{@render children?.()}</ContentOrElse>
  {:else if children !== undefined && children !== null && children !== ''}
    {children}
  {/if}
</div>
