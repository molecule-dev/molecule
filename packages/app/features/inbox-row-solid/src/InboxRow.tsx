/**
 * Solid inbox / message-list row: selection slot + star toggle + avatar +
 * sender/labels + subject/preview + attachment/unread/timestamp.
 *
 * Solid counterpart of `@molecule/app-inbox-row-react`'s `InboxRow` — the same
 * props (React names), the same DOM for the same input, and the same i18n keys.
 *
 * @module
 */

import { type Component, createUniqueId, type JSX } from 'solid-js'

import { PresentWhileNode, rendersNode, resolveNode, useTranslation } from '@molecule/app-solid'
import { getClassMap } from '@molecule/app-ui'
import { Avatar } from '@molecule/app-ui-solid'

import type {
  InboxRowBodyProps,
  InboxRowLabelsProps,
  InboxRowPreviewProps,
  InboxRowProps,
  InboxRowSelectionProps,
  InboxRowSenderProps,
  InboxRowSubjectProps,
  InboxRowTimestampProps,
} from './types.js'

/** The flexible column for message content. */
export const InboxRowBody: Component<InboxRowBodyProps> = (props) => {
  const cm = getClassMap()
  return (
    <div
      class={cm.cn(cm.flex1, cm.stack(0), props.className)}
      data-mol-id={props.dataMolId}
      style={{ 'min-width': '0px' }}
    >
      {props.children}
    </div>
  )
}

/** The sender name. */
export const InboxRowSender: Component<InboxRowSenderProps> = (props) => {
  const cm = getClassMap()
  return (
    <span class={cm.cn(cm.textSize('sm'), props.className)} data-mol-id={props.dataMolId}>
      {props.children}
    </span>
  )
}

/** The subject line. */
export const InboxRowSubject: Component<InboxRowSubjectProps> = (props) => {
  const cm = getClassMap()
  return (
    <span class={cm.cn(cm.textSize('sm'), props.className)} data-mol-id={props.dataMolId}>
      {props.children}
    </span>
  )
}

/** The message preview. */
export const InboxRowPreview: Component<InboxRowPreviewProps> = (props) => {
  const cm = getClassMap()
  return (
    <span
      class={cm.cn(cm.textSize('sm'), cm.sp('ml', 2), props.className)}
      data-mol-id={props.dataMolId}
      style={{ opacity: '0.6' }}
    >
      {props.children}
    </span>
  )
}

/** The group of message labels. */
export const InboxRowLabels: Component<InboxRowLabelsProps> = (props) => {
  const cm = getClassMap()
  return (
    <span
      class={cm.cn(
        cm.flex({ align: 'center', gap: 'xs' }),
        cm.position('relative'),
        props.className,
      )}
      data-mol-id={props.dataMolId}
    >
      {props.children}
    </span>
  )
}

/** The selection control above the row open button. */
export const InboxRowSelection: Component<InboxRowSelectionProps> = (props) => {
  const cm = getClassMap()
  return (
    <span class={cm.cn(cm.position('relative'), props.className)} data-mol-id={props.dataMolId}>
      {props.children}
    </span>
  )
}

/** The message timestamp. */
export const InboxRowTimestamp: Component<InboxRowTimestampProps> = (props) => {
  const cm = getClassMap()
  return (
    <span
      class={cm.cn(cm.textSize('xs'), cm.shrink0, props.className)}
      data-mol-id={props.dataMolId}
    >
      {props.children}
    </span>
  )
}

/**
 * Inbox / email message list row — sender + subject + preview + timestamp +
 * unread/star indicators. Generalizes beyond email to any "message list" UI
 * (chat lists, notification archives, ticket queues).
 *
 * @param props - Component props (see {@link InboxRowProps}).
 * @returns The rendered inbox row.
 */
export const InboxRow: Component<InboxRowProps> = (props) => {
  const cm = getClassMap()
  const { t } = useTranslation()
  /** Base of the two ids that name the open button (Solid's `createUniqueId`). */
  const nameId = createUniqueId()
  const content = resolveNode(() => props.children)
  const sender = resolveNode(() => props.sender)
  const subject = resolveNode(() => props.subject)
  const previewNode = resolveNode(() => props.preview)
  const labelNode = resolveNode(() => props.labels)
  const hasName = (): boolean => rendersNode(sender()) || rendersNode(subject())
  const showMessage = (): boolean =>
    !rendersNode(content()) || hasName() || rendersNode(previewNode()) || rendersNode(labelNode())
  const contentId = (): string | undefined =>
    props.onClick && rendersNode(content()) && !hasName() ? `${nameId}-content` : undefined
  const senderName = (): string => {
    const name = sender()
    return typeof name === 'string'
      ? name
      : t('inboxRow.sender', undefined, { defaultValue: 'Sender' })
  }

  /** The star button's fixed inline style (React's object, in CSS terms). */
  const starStyle = (): Record<string, string> => ({
    background: 'none',
    border: 'none',
    'font-size': '16px',
  })

  /**
   * The unread dot's box inline style (its colour is the ClassMap's info
   * tone). Read through a call so the DOM style runtime applies it through
   * the CSSOM, exactly as React does: a static style object is serialized
   * into the attribute at compile time, which would leave values React
   * normalizes (a hex colour is serialized in its expanded form) unnormalized.
   */
  const dotStyle = (): Record<string, string> => ({
    width: '8px',
    height: '8px',
    'border-radius': '50%',
  })

  /**
   * The star toggle. Paints above the open button when the row is clickable
   * and keeps its own clicks.
   */
  const starControl = (): JSX.Element => (
    <button
      type="button"
      onClick={() => props.onToggleStar?.()}
      aria-pressed={props.starred}
      data-mol-id="inbox-row-star"
      aria-label={
        props.starred
          ? t('inboxRow.unstar', undefined, { defaultValue: 'Unstar' })
          : t('inboxRow.star', undefined, { defaultValue: 'Star' })
      }
      class={cm.cn(
        cm.cursorPointer,
        cm.touchTarget,
        props.starred ? cm.textTone('warning') : cm.textMuted,
        props.onClick ? cm.position('relative') : undefined,
      )}
      style={starStyle()}
    >
      ★
    </button>
  )

  /**
   * The open button's native resets. Read through a call so the DOM style
   * runtime applies it through the CSSOM, exactly as React does (see
   * {@link dotStyle}).
   */
  const openStyle = (): Record<string, string> => ({
    background: 'transparent',
    border: 'none',
    padding: '0px',
  })

  /**
   * The row's open action: an empty, transparent native button covering the
   * whole row (Enter / Space activate it natively), named by the sender and
   * the subject. A sibling of the row's other controls, not their wrapper, so
   * a button may carry it.
   */
  const openButton = (): JSX.Element => (
    <button
      type="button"
      aria-labelledby={contentId() ?? `${nameId}-sender ${nameId}-subject`}
      data-mol-id="inbox-row-open"
      onClick={() => props.onClick?.()}
      class={cm.cn(cm.position('absolute'), cm.inset0, cm.cursorPointer)}
      style={openStyle()}
    />
  )

  /**
   * The row's label text: sender + labels, subject + preview. The sender and
   * the subject carry the two ids that name the open button.
   *
   * @returns The label rows.
   */
  const labelRows = (): JSX.Element =>
    props.layout === 'single-line' ? (
      <>
        <span
          id={props.onClick ? `${nameId}-sender` : undefined}
          class={cm.cn(cm.textSize('sm'), cm.shrink0)}
        >
          {sender()}
        </span>
        <PresentWhileNode node={labelNode()}>
          {(labels) => (
            <span
              class={cm.cn(
                cm.flex({ align: 'center', gap: 'xs' }),
                cm.shrink0,
                props.onClick ? cm.position('relative') : undefined,
              )}
            >
              {labels()}
            </span>
          )}
        </PresentWhileNode>
        <div
          class={cm.flex1}
          style={{
            'min-width': '0px',
            overflow: 'hidden',
            'text-overflow': 'ellipsis',
            'white-space': 'nowrap',
          }}
        >
          <span id={props.onClick ? `${nameId}-subject` : undefined} class={cm.textSize('sm')}>
            {subject()}
          </span>
          <PresentWhileNode node={previewNode()}>
            {(preview) => (
              <span class={cm.cn(cm.textSize('sm'), cm.sp('ml', 2))} style={{ opacity: '0.6' }}>
                — {preview()}
              </span>
            )}
          </PresentWhileNode>
        </div>
      </>
    ) : (
      <>
        <div class={cm.flex({ align: 'baseline', gap: 'sm' })}>
          <span id={props.onClick ? `${nameId}-sender` : undefined} class={cm.textSize('sm')}>
            {sender()}
          </span>
          <PresentWhileNode node={labelNode()}>
            {(labels) => (
              <span
                class={cm.cn(
                  cm.flex({ align: 'center', gap: 'xs' }),
                  props.onClick ? cm.position('relative') : undefined,
                )}
              >
                {labels()}
              </span>
            )}
          </PresentWhileNode>
        </div>
        <div style={{ overflow: 'hidden', 'text-overflow': 'ellipsis', 'white-space': 'nowrap' }}>
          <span id={props.onClick ? `${nameId}-subject` : undefined} class={cm.textSize('sm')}>
            {subject()}
          </span>
          <PresentWhileNode node={previewNode()}>
            {(preview) => (
              <span class={cm.cn(cm.textSize('sm'), cm.sp('ml', 2))} style={{ opacity: '0.6' }}>
                — {preview()}
              </span>
            )}
          </PresentWhileNode>
        </div>
      </>
    )

  return (
    <div
      id={contentId()}
      class={cm.cn(
        cm.flex({ align: 'center', gap: 'sm' }),
        cm.sp('px', 3),
        cm.sp('py', 2),
        props.onClick ? cm.position('relative') : undefined,
        props.className,
      )}
      style={props.unread ? { 'font-weight': '600' } : undefined}
    >
      {props.onClick ? openButton() : undefined}
      <PresentWhileNode node={props.selectionSlot}>
        {(selection) => (
          <span class={props.onClick ? cm.position('relative') : undefined}>{selection()}</span>
        )}
      </PresentWhileNode>
      {props.onToggleStar !== undefined ? starControl() : undefined}
      {!props.hideAvatar && (showMessage() || props.senderAvatarSrc != null) ? (
        <Avatar src={props.senderAvatarSrc} alt={senderName()} name={senderName()} size="sm" />
      ) : undefined}
      {showMessage() && (
        <div
          class={cm.cn(
            cm.flex1,
            props.layout === 'single-line'
              ? cm.flex({ align: 'baseline', gap: 'sm' })
              : cm.stack(0),
          )}
          style={{ 'min-width': '0px' }}
        >
          {labelRows()}
        </div>
      )}
      {props.hasAttachment ? (
        <span
          aria-label={t('inboxRow.hasAttachment', undefined, { defaultValue: 'Has attachment' })}
        >
          📎
        </span>
      ) : undefined}
      {props.unread ? (
        <span aria-hidden="true" class={cm.bgTone('info')} style={dotStyle()} />
      ) : undefined}
      <PresentWhileNode node={props.timestamp}>
        {(timestamp) => <span class={cm.cn(cm.textSize('xs'), cm.shrink0)}>{timestamp()}</span>}
      </PresentWhileNode>
      {content()}
    </div>
  )
}
