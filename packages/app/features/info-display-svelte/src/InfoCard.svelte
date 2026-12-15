<!--
  InfoCard: the Svelte counterpart of `@molecule/app-info-display-react`'s
  `InfoCard` — a Card wrapping a DefinitionList under a title, with optional
  icon and header actions. Same props (React names), same DOM for the same
  input. `title`, `icon` and `actions` are node-valued: a snippet renders,
  plain text prints.
-->
<script lang="ts">
  import { ContentOrElse, PresentWhileContent } from '@molecule/app-svelte'
  import { getClassMap } from '@molecule/app-ui'
  import { Card } from '@molecule/app-ui-svelte'

  import DefinitionList from './DefinitionList.svelte'
  import type { InfoCardProps } from './types.js'

  let {
    title,
    icon,
    actions,
    fields,
    columns = 1,
    children,
    className,
    dataMolId,
  }: InfoCardProps = $props()

  const cm = $derived(getClassMap())
  const stackClass = $derived(cm.stack(3))
  const headerClass = $derived(cm.flex({ justify: 'between', align: 'center', gap: 'sm' }))
  const innerClass = $derived(cm.flex({ align: 'center', gap: 'sm' }))
  const titleClass = $derived(cm.cn(cm.textSize('base'), cm.fontWeight('semibold')))
  let titlePresent = $state(false)
  let iconPresent = $state(false)
  let actionsPresent = $state(false)
  let childrenPresent = $state<boolean>()
  const emptySnippet = $derived(typeof children === 'function' && childrenPresent === false)
</script>

{#snippet renderIcon()}
  {#if typeof icon === 'function'}{@render icon?.()}{:else if icon}{icon}{/if}
{/snippet}
{#snippet renderTitle()}
  {#if typeof title === 'function'}{@render title?.()}{:else}{title}{/if}
{/snippet}
{#snippet renderActions()}
  {#if typeof actions === 'function'}{@render actions?.()}{:else if actions}{actions}{/if}
{/snippet}

<Card className={cm.cn(className)} data-mol-id={dataMolId}>
  {#if fields != null || children == null || children === ''}
    <div class={stackClass}>
      <header class={headerClass}>
        <div class={innerClass}>
          {@render renderIcon?.()}
          <h3 class={titleClass}>{@render renderTitle?.()}</h3>
        </div>
        {@render renderActions?.()}
      </header>
      <DefinitionList {fields} {columns} />
    </div>
  {:else if title || icon || actions || emptySnippet}
    <PresentWhileContent
      class={stackClass}
      present={emptySnippet || titlePresent || iconPresent || actionsPresent}
    >
      <header class={headerClass}>
        <div class={innerClass}>
          <ContentOrElse bind:present={iconPresent}>
            {@render renderIcon?.()}
          </ContentOrElse>
          {#if title || emptySnippet}
            <PresentWhileContent tag="h3" class={titleClass} present={emptySnippet || titlePresent}>
              <ContentOrElse bind:present={titlePresent}>
                {@render renderTitle?.()}
              </ContentOrElse>
            </PresentWhileContent>
          {/if}
        </div>
        <ContentOrElse bind:present={actionsPresent}>
          {@render renderActions?.()}
        </ContentOrElse>
      </header>
      {#if emptySnippet}<DefinitionList {columns} />{/if}
    </PresentWhileContent>
  {/if}
  {#if typeof children === 'function'}
    <ContentOrElse bind:present={childrenPresent}>
      {@render children?.()}
    </ContentOrElse>
  {:else if children != null}
    {children}
  {/if}
</Card>
