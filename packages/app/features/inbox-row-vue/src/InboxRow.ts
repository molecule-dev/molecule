/**
 * Vue inbox / message-list row: selection slot + star toggle + avatar +
 * sender/labels + subject/preview + attachment/unread/timestamp.
 *
 * Vue counterpart of `@molecule/app-inbox-row-react`'s `InboxRow` — the same
 * props (React names), the same DOM for the same input, and the same i18n keys.
 *
 * @module
 */

import { defineComponent, h, type PropType, useId, type VNode, type VNodeChild } from 'vue'

import { getClassMap } from '@molecule/app-ui'
import { Avatar } from '@molecule/app-ui-vue'
import { toChildArray, useTranslation } from '@molecule/app-vue'

/**
 * Resolves a node-valued prop that may also arrive as a same-named slot: a
 * prop that was given wins (React's single source of truth — a later `null`
 * removes the node, as React does), and the slot is used only while the prop
 * is absent. An absent pair contributes nothing.
 *
 * @param prop - The prop value, when the caller passed the prop.
 * @param slot - The slot render function, when the caller passed the slot.
 * @returns The children to render.
 */
const nodeValue = (prop: VNodeChild, slot: (() => VNodeChild[]) | undefined): VNodeChild[] =>
  // An empty list renders nothing, as React's slot() treats it.
  toChildArray(prop !== undefined ? prop : slot?.())

/** The flexible column for message content. */
export const InboxRowBody = defineComponent({
  name: 'InboxRowBody',
  props: { children: null, className: String, dataMolId: String },
  setup(props, { slots }) {
    const cm = getClassMap()
    return () =>
      h(
        'div',
        {
          class: cm.cn(cm.flex1, cm.stack(0), props.className),
          'data-mol-id': props.dataMolId,
          style: { minWidth: '0px' },
        },
        slots.default ? slots.default() : toChildArray(props.children),
      )
  },
})

/** The sender name. */
export const InboxRowSender = defineComponent({
  name: 'InboxRowSender',
  props: { children: null, className: String, dataMolId: String },
  setup(props, { slots }) {
    const cm = getClassMap()
    return () =>
      h(
        'span',
        { class: cm.cn(cm.textSize('sm'), props.className), 'data-mol-id': props.dataMolId },
        slots.default ? slots.default() : toChildArray(props.children),
      )
  },
})

/** The subject line. */
export const InboxRowSubject = defineComponent({
  name: 'InboxRowSubject',
  props: { children: null, className: String, dataMolId: String },
  setup(props, { slots }) {
    const cm = getClassMap()
    return () =>
      h(
        'span',
        { class: cm.cn(cm.textSize('sm'), props.className), 'data-mol-id': props.dataMolId },
        slots.default ? slots.default() : toChildArray(props.children),
      )
  },
})

/** The message preview. */
export const InboxRowPreview = defineComponent({
  name: 'InboxRowPreview',
  props: { children: null, className: String, dataMolId: String },
  setup(props, { slots }) {
    const cm = getClassMap()
    return () =>
      h(
        'span',
        {
          class: cm.cn(cm.textSize('sm'), cm.sp('ml', 2), props.className),
          'data-mol-id': props.dataMolId,
          style: { opacity: '0.6' },
        },
        slots.default ? slots.default() : toChildArray(props.children),
      )
  },
})

/** The group of message labels. */
export const InboxRowLabels = defineComponent({
  name: 'InboxRowLabels',
  props: { children: null, className: String, dataMolId: String },
  setup(props, { slots }) {
    const cm = getClassMap()
    return () =>
      h(
        'span',
        {
          class: cm.cn(
            cm.flex({ align: 'center', gap: 'xs' }),
            cm.position('relative'),
            props.className,
          ),
          'data-mol-id': props.dataMolId,
        },
        slots.default ? slots.default() : toChildArray(props.children),
      )
  },
})

/** The selection control above the row open button. */
export const InboxRowSelection = defineComponent({
  name: 'InboxRowSelection',
  props: { children: null, className: String, dataMolId: String },
  setup(props, { slots }) {
    const cm = getClassMap()
    return () =>
      h(
        'span',
        { class: cm.cn(cm.position('relative'), props.className), 'data-mol-id': props.dataMolId },
        slots.default ? slots.default() : toChildArray(props.children),
      )
  },
})

/** The message timestamp. */
export const InboxRowTimestamp = defineComponent({
  name: 'InboxRowTimestamp',
  props: { children: null, className: String, dataMolId: String },
  setup(props, { slots }) {
    const cm = getClassMap()
    return () =>
      h(
        'span',
        {
          class: cm.cn(cm.textSize('xs'), cm.shrink0, props.className),
          'data-mol-id': props.dataMolId,
        },
        slots.default ? slots.default() : toChildArray(props.children),
      )
  },
})

/**
 * Inbox / email message list row — sender + subject + preview + timestamp +
 * unread/star indicators. Generalizes beyond email to any "message list" UI
 * (chat lists, notification archives, ticket queues).
 *
 * @param props - Component props (see {@link InboxRowProps}).
 * @returns The inbox row component.
 */
export const InboxRow = defineComponent({
  name: 'InboxRow',
  props: {
    children: null,
    sender: { type: null, default: undefined },
    senderAvatarSrc: { type: String, default: undefined },
    subject: { type: null, default: undefined },
    preview: { type: null, default: undefined },
    timestamp: { type: null, default: undefined },
    unread: { type: Boolean, default: undefined },
    starred: { type: Boolean, default: undefined },
    hasAttachment: { type: Boolean, default: undefined },
    labels: { type: null, default: undefined },
    selectionSlot: { type: null, default: undefined },
    /**
     * Click handler — typically opens the message. While it is set, the whole
     * row is clickable through a transparent native button laid over it, named
     * by the sender and the subject (two ids, `aria-labelledby="<senderId>
     * <subjectId>"`); the inner controls — the star toggle, the selection slot
     * and the labels slot — sit above that button and keep their own clicks.
     */
    onClick: { type: Function as PropType<() => void>, default: undefined },
    onToggleStar: { type: Function as PropType<() => void>, default: undefined },
    hideAvatar: { type: Boolean, default: undefined },
    layout: { type: String as PropType<'two-line' | 'single-line'>, default: undefined },
    className: { type: String, default: undefined },
  },
  setup(props, { slots }) {
    const cm = getClassMap()
    const { t } = useTranslation()
    /** Base of the two ids that name the open button (Vue's `useId`). */
    const nameId = useId()

    return (): VNode => {
      const defaultChildren = toChildArray(slots.default ? slots.default() : props.children)
      const sender = nodeValue(props.sender, slots.sender)
      const subject = nodeValue(props.subject, slots.subject)
      const preview = nodeValue(props.preview, slots.preview)
      const labels = nodeValue(props.labels, slots.labels)
      const showMessage =
        !defaultChildren.length ||
        !!(sender.length || subject.length || preview.length || labels.length)
      const contentId =
        props.onClick && defaultChildren.length && !sender.length && !subject.length
          ? `${nameId}-content`
          : undefined
      const senderId = props.onClick ? `${nameId}-sender` : undefined
      const subjectId = props.onClick ? `${nameId}-subject` : undefined
      const openLabelledBy = props.onClick ? `${nameId}-sender ${nameId}-subject` : undefined

      const senderName =
        typeof props.sender === 'string'
          ? props.sender
          : t('inboxRow.sender', undefined, { defaultValue: 'Sender' })

      /** The star button's fixed inline style (React's object, in CSS terms). */
      const starStyle = {
        background: 'none',
        border: 'none',
        fontSize: '16px',
      }

      const children: VNodeChild[] = []

      // The row's open action: an empty, transparent native button covering
      // the whole row (Enter / Space activate it natively), named by the
      // sender and the subject. A sibling of the row's other controls, not
      // their wrapper, so a button may carry it.
      if (props.onClick) {
        children.push(
          h('button', {
            type: 'button',
            'aria-labelledby': contentId ?? openLabelledBy,
            'data-mol-id': 'inbox-row-open',
            onClick: () => props.onClick?.(),
            class: cm.cn(cm.position('absolute'), cm.inset0, cm.cursorPointer),
            style: { background: 'transparent', border: 'none', padding: '0px' },
          }),
        )
      }

      // The selection slot, wrapped consistently so toggling `onClick` does not
      // change flex item structure.
      const selection = [...nodeValue(props.selectionSlot, slots.selectionSlot)]
      if (selection.length) {
        children.push(
          h('span', { class: props.onClick ? cm.position('relative') : undefined }, selection),
        )
      }

      if (props.onToggleStar !== undefined) {
        children.push(
          h(
            'button',
            {
              type: 'button',
              // Raised above the open button when clickable, so its click cannot
              // reach the row's open action.
              onClick: () => props.onToggleStar?.(),
              'aria-pressed': props.starred,
              'data-mol-id': 'inbox-row-star',
              'aria-label': props.starred
                ? t('inboxRow.unstar', undefined, { defaultValue: 'Unstar' })
                : t('inboxRow.star', undefined, { defaultValue: 'Star' }),
              class: cm.cn(
                cm.cursorPointer,
                cm.touchTarget,
                props.starred ? cm.textTone('warning') : cm.textMuted,
                props.onClick ? cm.position('relative') : undefined,
              ),
              style: starStyle,
            },
            '★',
          ),
        )
      }

      if (!props.hideAvatar && (showMessage || props.senderAvatarSrc != null)) {
        children.push(
          h(Avatar, {
            src: props.senderAvatarSrc,
            alt: senderName,
            name: senderName,
            size: 'sm',
          }),
        )
      }

      const isSingleLine = props.layout === 'single-line'
      const subjectRow: VNodeChild[] = [
        h('span', { id: subjectId, class: cm.textSize('sm') }, subject),
      ]
      if (preview.length > 0) {
        subjectRow.push(
          h(
            'span',
            {
              class: cm.cn(cm.textSize('sm'), cm.sp('ml', 2)),
              style: { opacity: '0.6' },
            },
            ['— ', ...preview],
          ),
        )
      }

      if (showMessage && isSingleLine) {
        const singleRow: VNodeChild[] = [
          h('span', { id: senderId, class: cm.cn(cm.textSize('sm'), cm.shrink0) }, sender),
        ]
        if (labels.length > 0) {
          singleRow.push(
            h(
              'span',
              {
                class: cm.cn(
                  cm.flex({ align: 'center', gap: 'xs' }),
                  cm.shrink0,
                  props.onClick ? cm.position('relative') : undefined,
                ),
              },
              labels,
            ),
          )
        }
        singleRow.push(
          h(
            'div',
            {
              class: cm.flex1,
              style: {
                minWidth: '0px',
                overflow: 'hidden',
                textOverflow: 'ellipsis',
                whiteSpace: 'nowrap',
              },
            },
            subjectRow,
          ),
        )
        children.push(
          h(
            'div',
            {
              class: cm.cn(cm.flex1, cm.flex({ align: 'baseline', gap: 'sm' })),
              style: { minWidth: '0px' },
            },
            singleRow,
          ),
        )
      } else if (showMessage) {
        const senderRow: VNodeChild[] = [
          // The id names the open button (React's two `aria-labelledby` ids).
          h('span', { id: senderId, class: cm.textSize('sm') }, sender),
        ]
        if (labels.length > 0) {
          senderRow.push(
            h(
              'span',
              {
                class: cm.cn(
                  cm.flex({ align: 'center', gap: 'xs' }),
                  props.onClick ? cm.position('relative') : undefined,
                ),
              },
              labels,
            ),
          )
        }

        /** The row's label text: sender + labels, subject + preview. */
        const labelRows: VNodeChild[] = [
          h('div', { class: cm.flex({ align: 'baseline', gap: 'sm' }) }, senderRow),
          h(
            'div',
            { style: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } },
            subjectRow,
          ),
        ]

        children.push(
          h('div', { class: cm.cn(cm.flex1, cm.stack(0)), style: { minWidth: '0px' } }, labelRows),
        )
      }

      if (props.hasAttachment) {
        children.push(
          h(
            'span',
            {
              'aria-label': t('inboxRow.hasAttachment', undefined, {
                defaultValue: 'Has attachment',
              }),
            },
            '📎',
          ),
        )
      }

      if (props.unread) {
        children.push(
          h('span', {
            'aria-hidden': true,
            class: cm.bgTone('info'),
            style: { width: '8px', height: '8px', borderRadius: '50%' },
          }),
        )
      }

      const timestamp = nodeValue(props.timestamp, slots.timestamp)
      if (timestamp.length > 0) {
        children.push(h('span', { class: cm.cn(cm.textSize('xs'), cm.shrink0) }, timestamp))
      }

      return h(
        'div',
        {
          id: contentId,
          class: cm.cn(
            cm.flex({ align: 'center', gap: 'sm' }),
            cm.sp('px', 3),
            cm.sp('py', 2),
            props.onClick ? cm.position('relative') : undefined,
            props.className,
          ),
          style: props.unread ? { fontWeight: '600' } : undefined,
        },
        [...children, ...defaultChildren],
      )
    }
  },
})
