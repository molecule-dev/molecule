<!--
  WikiPageHeader: the Svelte counterpart of
  `@molecule/app-wiki-page-header-react`'s `WikiPageHeader` — breadcrumb +
  title + meta row (version, updated time/by, tags) + Edit/History action
  buttons. Same props, same DOM for the same input; the node props are
  snippets (or plain strings).
-->
<script lang="ts">
  import { ContentOrElse, PresentWhileContent, useTranslation } from '@molecule/app-svelte'
  import { getClassMap } from '@molecule/app-ui'
  import { Button } from '@molecule/app-ui-svelte'

  import type { WikiPageHeaderProps } from './types.js'

  let {
    title,
    breadcrumb,
    version,
    updatedAt,
    updatedBy,
    tags,
    onEdit,
    onHistory,
    extraActions,
    children,
    className,
  }: WikiPageHeaderProps = $props()

  const { t } = useTranslation()
  const cm = $derived(getClassMap())

  let titlePresent = $state<boolean | undefined>(undefined)
  let breadcrumbPresent = $state<boolean | undefined>(undefined)
  let versionPresent = $state<boolean | undefined>(undefined)
  let updatedAtPresent = $state<boolean | undefined>(undefined)
  let updatedByPresent = $state<boolean | undefined>(undefined)
  let tagsPresent = $state<boolean | undefined>(undefined)
  let extraActionsPresent = $state<boolean | undefined>(undefined)

  const hasAnyLegacyProp = $derived(
    title !== undefined ||
      breadcrumb !== undefined ||
      version !== undefined ||
      updatedAt !== undefined ||
      updatedBy !== undefined ||
      tags !== undefined ||
      onEdit !== undefined ||
      onHistory !== undefined ||
      extraActions !== undefined,
  )

  const hasLegacy = $derived(
    (typeof title === 'function' ? titlePresent === true : Boolean(title)) ||
      (typeof breadcrumb === 'function' ? breadcrumbPresent === true : Boolean(breadcrumb)) ||
      (typeof version === 'function' ? versionPresent === true : Boolean(version)) ||
      (typeof updatedAt === 'function' ? updatedAtPresent === true : Boolean(updatedAt)) ||
      (typeof updatedBy === 'function' ? updatedByPresent === true : Boolean(updatedBy)) ||
      (typeof tags === 'function' ? tagsPresent === true : Boolean(tags)) ||
      onEdit !== undefined ||
      onHistory !== undefined ||
      (typeof extraActions === 'function' ? extraActionsPresent === true : Boolean(extraActions)),
  )
</script>

<header class={cm.cn(cm.stack(2), className)}>
  {#if hasAnyLegacyProp}
    {#if typeof breadcrumb === 'function'}
      <ContentOrElse bind:present={breadcrumbPresent}>{@render breadcrumb?.()}</ContentOrElse>
    {:else if breadcrumb}
      {breadcrumb}
    {/if}
    <PresentWhileContent
      tag="div"
      present={hasLegacy}
      class={cm.flex({ justify: 'between', align: 'start', gap: 'md', wrap: 'wrap' })}
    >
      <h1 class={cm.cn(cm.textSize('3xl'), cm.fontWeight('bold'))}>
        {#if typeof title === 'function'}
          <ContentOrElse bind:present={titlePresent}>{@render title?.()}</ContentOrElse>
        {:else}
          {title}
        {/if}
      </h1>
      <div class={cm.flex({ align: 'center', gap: 'sm' })}>
        {#if onEdit}
          <Button variant="ghost" size="sm" onClick={onEdit}>
            {t('wiki.edit', {}, { defaultValue: 'Edit' })}
          </Button>
        {/if}
        {#if onHistory}
          <Button variant="ghost" size="sm" onClick={onHistory}>
            {t('wiki.history', {}, { defaultValue: 'History' })}
          </Button>
        {/if}
        {#if typeof extraActions === 'function'}
          <ContentOrElse bind:present={extraActionsPresent}
            >{@render extraActions?.()}</ContentOrElse
          >
        {:else if extraActions}
          {extraActions}
        {/if}
      </div>
    </PresentWhileContent>
    <PresentWhileContent
      tag="div"
      present={hasLegacy}
      class={cm.flex({ align: 'center', gap: 'sm', wrap: 'wrap' })}
    >
      {#if typeof version === 'function'}
        <PresentWhileContent
          tag="span"
          present={versionPresent === true}
          class={cm.cn(cm.textSize('xs'), cm.fontWeight('semibold'))}
        >
          <ContentOrElse bind:present={versionPresent}>{@render version?.()}</ContentOrElse>
        </PresentWhileContent>
      {:else if version}
        <span class={cm.cn(cm.textSize('xs'), cm.fontWeight('semibold'))}>{version}</span>
      {/if}
      {#if typeof updatedAt === 'function'}
        <PresentWhileContent
          tag="span"
          present={updatedAtPresent === true}
          class={cm.textSize('xs')}
        >
          {t('wiki.updatedAt', {}, { defaultValue: 'Updated' })}
          <ContentOrElse bind:present={updatedAtPresent}>{@render updatedAt?.()}</ContentOrElse>
        </PresentWhileContent>
      {:else if updatedAt}
        <span class={cm.textSize('xs')}>
          {t('wiki.updatedAt', {}, { defaultValue: 'Updated' })}
          {updatedAt}
        </span>
      {/if}
      {#if typeof updatedBy === 'function'}
        <PresentWhileContent
          tag="span"
          present={updatedByPresent === true}
          class={cm.textSize('xs')}
        >
          · <ContentOrElse bind:present={updatedByPresent}>{@render updatedBy?.()}</ContentOrElse>
        </PresentWhileContent>
      {:else if updatedBy}
        <span class={cm.textSize('xs')}>· {updatedBy}</span>
      {/if}
      {#if typeof tags === 'function'}
        <PresentWhileContent
          tag="span"
          present={tagsPresent === true}
          class={cm.flex({ align: 'center', gap: 'xs' })}
        >
          <ContentOrElse bind:present={tagsPresent}>{@render tags?.()}</ContentOrElse>
        </PresentWhileContent>
      {:else if tags}
        <span class={cm.flex({ align: 'center', gap: 'xs' })}>{tags}</span>
      {/if}
    </PresentWhileContent>
  {/if}
  {#if typeof children === 'function'}{@render children?.()}{:else if children !== undefined && children !== null}{children}{/if}
</header>
