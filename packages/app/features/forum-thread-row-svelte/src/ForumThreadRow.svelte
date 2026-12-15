<!--
  ForumThreadRow: the Svelte counterpart of
  `@molecule/app-forum-thread-row-react`'s `ForumThreadRow` — discussion-board
  thread row with title, optional excerpt, vote score, reply/view counts,
  pin/lock badges, author, timestamp, tag chips, and an optional vote-controls
  slot. Same props, same DOM for the same input. The marker labels ("Pinned" /
  "Locked", announced through `role="img"` + `aria-label`) and the counter
  labels ("votes", "{{count}} replies", "{{count}} views") go through `t()`
  with those English defaults — the same text, through the same keys, React
  renders.
-->
<script lang="ts">
  import { ContentOrElse, PresentWhileContent, useTranslation } from '@molecule/app-svelte'
  import { getClassMap } from '@molecule/app-ui'

  import type { ForumThreadRowProps } from './types.js'

  let {
    title,
    excerpt,
    voteScore,
    replyCount,
    viewCount,
    pinned,
    locked,
    author,
    createdAt,
    tags,
    voteControls,
    onClick,
    children,
    className,
  }: ForumThreadRowProps = $props()

  const { t } = useTranslation()

  const cm = $derived(getClassMap())
  let childrenPresent = $state<boolean>()
  const hasChildren = $derived(
    typeof children === 'function'
      ? childrenPresent !== false
      : children !== undefined && children !== null && children !== '',
  )
  const hasLegacy = $derived(
    title !== undefined ||
      Boolean(excerpt) ||
      voteScore !== undefined ||
      replyCount !== undefined ||
      viewCount !== undefined ||
      Boolean(pinned) ||
      Boolean(locked) ||
      Boolean(author) ||
      Boolean(createdAt) ||
      Boolean(tags) ||
      Boolean(voteControls),
  )
  const showLegacy = $derived(hasLegacy || !hasChildren)

  // The row's own text, through the same keys React renders (each `t()` read
  // is tracked, so a locale switch re-renders).
  const pinnedLabel = (): string =>
    t('forumThreadRow.aria.pinned', undefined, { defaultValue: 'Pinned' })
  const lockedLabel = (): string =>
    t('forumThreadRow.aria.locked', undefined, { defaultValue: 'Locked' })
  const votesLabel = (): string =>
    t('forumThreadRow.label.votes', undefined, { defaultValue: 'votes' })
  const repliesText = (): string | undefined =>
    replyCount === undefined
      ? undefined
      : t(
          'forumThreadRow.label.replies',
          { count: replyCount },
          {
            defaultValue: '{{count}} replies',
          },
        )
  const viewsText = (): string | undefined =>
    viewCount === undefined
      ? undefined
      : t('forumThreadRow.label.views', { count: viewCount }, { defaultValue: '{{count}} views' })

  // The open button is named by the title: the id goes on the `<h3>` itself,
  // so the row's accessible name is the thread title. The whole row is the hit
  // area, not a CTA — an empty, transparent button over the row; the inline
  // background/border/padding are native resets. React writes the shorthand
  // `border: 'none'` and `padding: 0`, which the CSSOM serializes as
  // `border: medium` and `0px` — Svelte writes the style attribute directly,
  // so this writes that same serialized form (identical computed style).
  const nameId = $props.id()

  // The timestamp span is in the page while `createdAt` renders something, the
  // separator aside — React's `createdAt && <span>· {createdAt}</span>`.
  let createdAtPresent = $state<boolean>()
</script>

<article
  class={cm.cn(
    cm.flex({ align: 'start', gap: 'sm' }),
    cm.sp('p', 3),
    onClick ? cm.position('relative') : undefined,
    className,
  )}
>
  {#if onClick}
    <button
      type="button"
      aria-labelledby={showLegacy ? nameId : undefined}
      data-mol-id="forum-thread-row-open"
      onclick={() => onClick?.()}
      class={cm.cn(cm.position('absolute'), cm.inset0, cm.cursorPointer)}
      style="background: transparent; border: medium; padding: 0px"
    ></button>
  {/if}
  {#if showLegacy}
    {#if voteControls}
      <PresentWhileContent class={cm.cn(cm.shrink0, onClick ? cm.position('relative') : undefined)}>
        {#if typeof voteControls === 'function'}{@render voteControls?.()}{:else}{voteControls}{/if}
      </PresentWhileContent>
    {/if}
    {#if voteScore !== undefined && !voteControls}
      <div class={cm.cn(cm.shrink0, cm.textCenter, cm.stack(0))}>
        <span class={cm.cn(cm.textSize('sm'), cm.fontWeight('bold'))}>{voteScore}</span>
        <span class={cm.textSize('xs')}>{votesLabel()}</span>
      </div>
    {/if}
    <div class={cm.cn(cm.flex1, cm.stack(1))}>
      <header class={cm.flex({ align: 'center', gap: 'sm', wrap: 'wrap' })}>
        {#if pinned}
          <span role="img" aria-label={pinnedLabel()} title={pinnedLabel()}>📌</span>
        {/if}
        {#if locked}
          <span role="img" aria-label={lockedLabel()} title={lockedLabel()}>🔒</span>
        {/if}
        <h3
          id={onClick ? nameId : undefined}
          class={cm.cn(cm.textSize('base'), cm.fontWeight('semibold'))}
        >
          {#if typeof title === 'function'}{@render title?.()}{:else if title !== undefined && title !== null}{title}{/if}
        </h3>
      </header>
      {#if excerpt}
        <PresentWhileContent tag="p" class={cm.textSize('sm')}>
          {#if typeof excerpt === 'function'}{@render excerpt?.()}{:else}{excerpt}{/if}
        </PresentWhileContent>
      {/if}
      <div class={cm.flex({ align: 'center', gap: 'sm', wrap: 'wrap' })}>
        {#if author}
          <PresentWhileContent
            tag="span"
            class={cm.cn(cm.textSize('xs'), cm.fontWeight('semibold'))}
          >
            {#if typeof author === 'function'}{@render author?.()}{:else}{author}{/if}
          </PresentWhileContent>
        {/if}
        {#if createdAt}
          <PresentWhileContent tag="span" class={cm.textSize('xs')} present={createdAtPresent}
            >· <ContentOrElse bind:present={createdAtPresent}
              >{#if typeof createdAt === 'function'}{@render createdAt?.()}{:else}{createdAt}{/if}</ContentOrElse
            ></PresentWhileContent
          >
        {/if}
        {#if repliesText() !== undefined}
          <span class={cm.textSize('xs')}>· {repliesText()}</span>
        {/if}
        {#if viewsText() !== undefined}
          <span class={cm.textSize('xs')}>· {viewsText()}</span>
        {/if}
      </div>
      {#if tags}
        <PresentWhileContent
          class={cm.cn(
            cm.flex({ align: 'center', gap: 'xs', wrap: 'wrap' }),
            onClick ? cm.position('relative') : undefined,
          )}
          style="align-self: flex-start"
        >
          {#if typeof tags === 'function'}{@render tags?.()}{:else}{tags}{/if}
        </PresentWhileContent>
      {/if}
    </div>
  {/if}
  {#if typeof children === 'function'}<ContentOrElse bind:present={childrenPresent}
      >{@render children?.()}</ContentOrElse
    >{:else if children !== undefined && children !== null}{children}{/if}
</article>
