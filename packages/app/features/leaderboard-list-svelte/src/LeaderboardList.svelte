<!--
  LeaderboardList: the Svelte counterpart of
  `@molecule/app-leaderboard-list-react`'s `LeaderboardList` — header row
  (title + actions) above a stack of rows. Same props, same DOM for the same
  input; `title`, `actions` and `emptyState` are snippet slots.

  Pass `items` to render one row per entry. Without `items`, the default
  snippet supplies the list's content directly.
-->
<script lang="ts" generics="T">
  import type { Snippet } from 'svelte'

  import { ContentOrElse, PresentWhileContent } from '@molecule/app-svelte'
  import { getClassMap } from '@molecule/app-ui'

  import type { LeaderboardListProps } from './types.js'

  let { children, title, actions, emptyState, className, ...rowProps }: LeaderboardListProps<T> =
    $props()

  const cm = $derived(getClassMap())
  const items = $derived(rowProps.items)
  const defaultChildren = $derived(
    'items' in rowProps ? undefined : (children as Snippet | undefined),
  )
</script>

<div class={cm.cn(cm.stack(2), className)}>
  {#if title || actions}
    <header class={cm.flex({ align: 'center', justify: 'between', gap: 'sm' })}>
      {#if title}
        <PresentWhileContent tag="h3" class={cm.cn(cm.textSize('sm'), cm.fontWeight('semibold'))}
          >{@render title?.()}</PresentWhileContent
        >
      {/if}
      {#if actions}{@render actions?.()}{/if}
    </header>
  {/if}
  {#if defaultChildren}
    <ContentOrElse children={defaultChildren} otherwise={emptyState} />
  {:else if items && items.length > 0}
    <div class={cm.stack(1)}>
      {#each items as item, i (i)}{@render children?.(item, i)}{/each}
    </div>
  {:else if emptyState}
    {@render emptyState?.()}
  {/if}
</div>
