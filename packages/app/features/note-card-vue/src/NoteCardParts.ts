/**
 * Vue composable sub-components for {@link NoteCard}: title, body, footer,
 * meta, and actions.
 *
 * @module
 */

import { defineComponent, h, type VNode, type VNodeChild } from 'vue'

import { getClassMap } from '@molecule/app-ui'
import { toChildArray } from '@molecule/app-vue'

/**
 * Resolves default slot content or `children` prop as a VNodeChild array.
 *
 * @param slot - Default slot function when passed.
 * @param prop - Explicit `children` prop when passed.
 * @returns Renderable child nodes.
 */
const childrenOf = (
  slot: (() => VNodeChild[]) | undefined,
  prop: VNodeChild | null | undefined,
): VNodeChild[] => (slot ? toChildArray(slot()) : toChildArray(prop))

/**
 * Title heading for composing a {@link NoteCard}.
 *
 * @param props - Component props (see {@link NoteCardTitleProps}).
 * @returns The title heading component.
 */
export const NoteCardTitle = defineComponent({
  name: 'NoteCardTitle',
  props: {
    children: null,
    className: String,
    dataMolId: String,
  },
  setup(props, { slots }) {
    const cm = getClassMap()
    return (): VNode =>
      h(
        'h3',
        {
          'data-mol-id': props.dataMolId,
          class: cm.cn(cm.textSize('sm'), cm.fontWeight('bold'), props.className),
        },
        childrenOf(slots.default, props.children),
      )
  },
})

/**
 * Pre-wrapped body region for composing a {@link NoteCard}.
 *
 * @param props - Component props (see {@link NoteCardBodyProps}).
 * @returns The body container component.
 */
export const NoteCardBody = defineComponent({
  name: 'NoteCardBody',
  props: {
    children: null,
    className: String,
    dataMolId: String,
  },
  setup(props, { slots }) {
    const cm = getClassMap()
    return (): VNode =>
      h(
        'div',
        {
          'data-mol-id': props.dataMolId,
          class: cm.cn(cm.textSize('sm'), props.className),
          style: { whiteSpace: 'pre-wrap' },
        },
        childrenOf(slots.default, props.children),
      )
  },
})

/**
 * Footer row for composing a {@link NoteCard}.
 *
 * @param props - Component props (see {@link NoteCardFooterProps}).
 * @returns The footer row component.
 */
export const NoteCardFooter = defineComponent({
  name: 'NoteCardFooter',
  props: {
    children: null,
    className: String,
    dataMolId: String,
  },
  setup(props, { slots }) {
    const cm = getClassMap()
    return (): VNode =>
      h(
        'footer',
        {
          'data-mol-id': props.dataMolId,
          class: cm.cn(
            cm.flex({ align: 'center', justify: 'between', gap: 'sm' }),
            props.className,
          ),
        },
        childrenOf(slots.default, props.children),
      )
  },
})

/**
 * Compact metadata label for composing a {@link NoteCardFooter}.
 *
 * @param props - Component props (see {@link NoteCardMetaProps}).
 * @returns The metadata span component.
 */
export const NoteCardMeta = defineComponent({
  name: 'NoteCardMeta',
  props: {
    children: null,
    className: String,
    dataMolId: String,
  },
  setup(props, { slots }) {
    const cm = getClassMap()
    return (): VNode =>
      h(
        'span',
        {
          'data-mol-id': props.dataMolId,
          class: cm.cn(cm.textSize('xs'), props.className),
        },
        childrenOf(slots.default, props.children),
      )
  },
})

/**
 * Interactive actions container positioned above a clickable {@link NoteCard}'s
 * overlay button.
 *
 * @param props - Component props (see {@link NoteCardActionsProps}).
 * @returns The actions wrapper component.
 */
export const NoteCardActions = defineComponent({
  name: 'NoteCardActions',
  props: {
    children: null,
    className: String,
    dataMolId: String,
  },
  setup(props, { slots }) {
    const cm = getClassMap()
    return (): VNode =>
      h(
        'div',
        {
          'data-mol-id': props.dataMolId,
          class: cm.cn(cm.position('relative'), props.className),
        },
        childrenOf(slots.default, props.children),
      )
  },
})
