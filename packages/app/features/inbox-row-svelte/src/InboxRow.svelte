<!--
  InboxRow: the Svelte counterpart of `@molecule/app-inbox-row-react`'s
  `InboxRow` — selection slot + star toggle + avatar + sender/labels +
  subject/preview + attachment/unread/timestamp. Same props (React names),
  same DOM for the same input. Node-valued props are snippets (a plain string
  or number renders as text), and every visible string goes through `t()` so a
  locale switch re-renders it.

  Inline styles go through the `reactStyle` action (CSSOM property setters),
  exactly as React's runtime applies them, so values normalize the same way.
  The subject line's whitespace lives inside tags: it is a block-level div, so
  a line break between its inline children would draw one space React does
  not render.
-->
<script lang="ts">
  import { ContentOrElse, PresentWhileContent, useTranslation } from '@molecule/app-svelte'
  import { getClassMap } from '@molecule/app-ui'
  import { Avatar, type CSSStyle, reactStyle } from '@molecule/app-ui-svelte'

  import type { InboxRowProps } from './types.js'

  let {
    children,
    sender,
    senderAvatarSrc,
    subject,
    preview,
    timestamp,
    unread,
    starred,
    hasAttachment,
    labels,
    selectionSlot,
    onClick,
    onToggleStar,
    hideAvatar = false,
    layout = 'two-line',
    className,
  }: InboxRowProps = $props()

  /** Base of the two ids that name the open button (Svelte's `$props.id`). */
  const nameId: string = $props.id()

  const cm = $derived(getClassMap())
  const { t } = useTranslation()

  // Every `t(…)` runs inside a `$derived`: it reads the i18n version under the
  // hood, so these re-run on a locale switch the way React's render-time `t`
  // calls re-run on a re-render.
  const senderName = $derived(
    typeof sender === 'string'
      ? sender
      : t('inboxRow.sender', undefined, { defaultValue: 'Sender' }),
  )
  const starLabel = $derived(t('inboxRow.star', undefined, { defaultValue: 'Star' }))
  const unstarLabel = $derived(t('inboxRow.unstar', undefined, { defaultValue: 'Unstar' }))
  const attachmentLabel = $derived(
    t('inboxRow.hasAttachment', undefined, { defaultValue: 'Has attachment' }),
  )

  /** The two ids that name the open button, while `onClick` is set. */
  const senderId = $derived(onClick ? `${nameId}-sender` : undefined)
  const subjectId = $derived(onClick ? `${nameId}-subject` : undefined)
  let composedSnippetPresent = $state<boolean>()
  let senderPresent = $state<boolean>()
  let subjectPresent = $state<boolean>()
  let labelsPresent = $state<boolean>()
  // The preview separator does not count as preview content.
  let previewPresent = $state<boolean>()
  const hasField = (value: InboxRowProps['sender'], present?: boolean): boolean =>
    typeof value === 'function' ? present !== false : value != null && value !== ''
  const hasChildren = $derived(hasField(children, composedSnippetPresent))
  const hasName = $derived(hasField(sender, senderPresent) || hasField(subject, subjectPresent))
  const showMessage = $derived(
    !hasChildren || hasName || hasField(preview, previewPresent) || hasField(labels, labelsPresent),
  )
  const contentId = $derived(onClick && hasChildren && !hasName ? `${nameId}-content` : undefined)
  const openLabelledBy = $derived(
    contentId ?? (onClick ? `${nameId}-sender ${nameId}-subject` : undefined),
  )

  /** React's row style: bold while unread. */
  const rowStyle = $derived<CSSStyle | undefined>(unread ? { fontWeight: '600' } : undefined)
  /** React's star-button inline style (its colour is a ClassMap tone below). */
  const starStyle = $derived<CSSStyle>({
    background: 'none',
    border: 'none',
    fontSize: '16px',
  })
  /** The unread dot's box style; its colour is the ClassMap's info tone. */
  const dotStyle: CSSStyle = {
    width: '8px',
    height: '8px',
    borderRadius: '50%',
  }
  /** The open button's native resets (React's transparent-cover style). */
  const openStyle: CSSStyle = {
    background: 'transparent',
    border: 'none',
    padding: '0px',
  }
</script>

{#snippet field(value: InboxRowProps['sender'])}
  {#if typeof value === 'function'}{@render value?.()}{:else}{value ?? ''}{/if}
{/snippet}

{#snippet senderField()}
  {#if typeof sender === 'function'}<ContentOrElse bind:present={senderPresent}
      >{@render sender?.()}</ContentOrElse
    >{:else}{@render field(sender)}{/if}
{/snippet}

{#snippet subjectField()}
  {#if typeof subject === 'function'}<ContentOrElse bind:present={subjectPresent}
      >{@render subject?.()}</ContentOrElse
    >{:else}{@render field(subject)}{/if}
{/snippet}

{#snippet labelsField()}
  {#if typeof labels === 'function'}<ContentOrElse bind:present={labelsPresent}
      >{@render labels?.()}</ContentOrElse
    >{:else}{@render field(labels)}{/if}
{/snippet}

{#snippet starButton()}
  <!-- Raised above the open button when clickable, so its click cannot reach
    the row's open action. -->
  <button
    type="button"
    onclick={() => onToggleStar?.()}
    aria-pressed={starred}
    data-mol-id="inbox-row-star"
    aria-label={starred ? unstarLabel : starLabel}
    class={cm.cn(
      cm.cursorPointer,
      cm.touchTarget,
      starred ? cm.textTone('warning') : cm.textMuted,
      onClick ? cm.position('relative') : undefined,
    )}
    use:reactStyle={starStyle}>★</button
  >
{/snippet}

<!-- The row's label text: sender + labels, subject + preview. The sender and
  the subject carry the two ids that name the open button. -->
{#snippet labelRows()}
  {#if layout === 'single-line'}
    <span id={senderId} class={cm.cn(cm.textSize('sm'), cm.shrink0)}>{@render senderField()}</span>
    {#if labels}
      <PresentWhileContent
        tag="span"
        class={cm.cn(
          cm.flex({ align: 'center', gap: 'xs' }),
          cm.shrink0,
          onClick ? cm.position('relative') : undefined,
        )}>{@render labelsField()}</PresentWhileContent
      >
    {/if}
    <div
      class={cm.flex1}
      use:reactStyle={{
        minWidth: '0px',
        overflow: 'hidden',
        textOverflow: 'ellipsis',
        whiteSpace: 'nowrap',
      }}
    >
      <span id={subjectId} class={cm.textSize('sm')}>{@render subjectField()}</span
      >{#if preview}<PresentWhileContent
          tag="span"
          class={cm.cn(cm.textSize('sm'), cm.sp('ml', 2))}
          style="opacity: 0.6;"
          present={previewPresent}
          >— <ContentOrElse bind:present={previewPresent}>{@render field(preview)}</ContentOrElse
          ></PresentWhileContent
        >{/if}
    </div>
  {:else}
    <div class={cm.flex({ align: 'baseline', gap: 'sm' })}>
      <span id={senderId} class={cm.textSize('sm')}>{@render senderField()}</span>
      {#if labels}
        <PresentWhileContent
          tag="span"
          class={cm.cn(
            cm.flex({ align: 'center', gap: 'xs' }),
            onClick ? cm.position('relative') : undefined,
          )}>{@render labelsField()}</PresentWhileContent
        >
      {/if}
    </div>
    <div use:reactStyle={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
      <span id={subjectId} class={cm.textSize('sm')}>{@render subjectField()}</span
      >{#if preview}<PresentWhileContent
          tag="span"
          class={cm.cn(cm.textSize('sm'), cm.sp('ml', 2))}
          style="opacity: 0.6;"
          present={previewPresent}
          >— <ContentOrElse bind:present={previewPresent}>{@render field(preview)}</ContentOrElse
          ></PresentWhileContent
        >{/if}
    </div>
  {/if}
{/snippet}

<div
  id={contentId}
  class={cm.cn(
    cm.flex({ align: 'center', gap: 'sm' }),
    cm.sp('px', 3),
    cm.sp('py', 2),
    onClick ? cm.position('relative') : undefined,
    className,
  )}
  use:reactStyle={rowStyle}
>
  {#if onClick}
    <!-- The row's open action: an empty, transparent native button covering
      the whole row (Enter / Space activate it natively), named by the sender
      and the subject. A sibling of the row's other controls, not their
      wrapper, so a button may carry it. -->
    <button
      type="button"
      aria-labelledby={openLabelledBy}
      data-mol-id="inbox-row-open"
      onclick={() => onClick?.()}
      class={cm.cn(cm.position('absolute'), cm.inset0, cm.cursorPointer)}
      use:reactStyle={openStyle}
    ></button>
  {/if}
  {#if selectionSlot}
    <PresentWhileContent tag="span" class={onClick ? cm.position('relative') : undefined}
      >{@render field(selectionSlot)}</PresentWhileContent
    >
  {/if}
  {#if onToggleStar !== undefined}
    {@render starButton()}
  {/if}
  {#if !hideAvatar && (showMessage || senderAvatarSrc != null)}
    <Avatar src={senderAvatarSrc} alt={senderName} name={senderName} size="sm" />
  {/if}
  {#if !hasChildren || sender != null || subject != null || preview != null || labels != null}<PresentWhileContent
      present={showMessage}
      class={cm.cn(
        cm.flex1,
        layout === 'single-line' ? cm.flex({ align: 'baseline', gap: 'sm' }) : cm.stack(0),
      )}
      style="min-width: 0px;"
    >
      {@render labelRows()}
    </PresentWhileContent>{/if}
  {#if hasAttachment}
    <span aria-label={attachmentLabel}>📎</span>
  {/if}
  {#if unread}
    <span aria-hidden="true" class={cm.bgTone('info')} use:reactStyle={dotStyle}></span>
  {/if}
  {#if timestamp}
    <PresentWhileContent tag="span" class={cm.cn(cm.textSize('xs'), cm.shrink0)}
      >{@render field(timestamp)}</PresentWhileContent
    >
  {/if}
  {#if typeof children === 'function'}<ContentOrElse bind:present={composedSnippetPresent}
      >{@render children?.()}</ContentOrElse
    >{:else if children !== undefined && children !== null}{children}{/if}
</div>
