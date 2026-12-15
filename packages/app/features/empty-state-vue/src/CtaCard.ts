/**
 * Vue inline CTA card.
 *
 * Vue counterpart of `@molecule/app-empty-state-react`'s `CtaCard` — the same
 * props (React names), the same DOM for the same input.
 *
 * @module
 */

import { defineComponent, h, type PropType, type VNode, type VNodeChild } from 'vue'

import { getClassMap } from '@molecule/app-ui'
import { toChildArray } from '@molecule/app-vue'

import type { CtaCardProps } from './types.js'

/**
 * A node as a render list, dropping the values React's `&&` treats as absent.
 *
 * @param node - The node value.
 * @returns The children to render.
 */
const nodesOf = (node: VNodeChild | null | undefined): VNodeChild[] => toChildArray(node)

/**
 * Resolves a node-valued prop that may also arrive as a same-named slot: the
 * slot wins, and an absent pair contributes nothing.
 *
 * @param slot - The slot render function, when the caller passed the slot.
 * @param prop - The prop value, when the caller passed the prop.
 * @returns The children to render.
 */
const slotOrProp = (
  slot: (() => VNodeChild[]) | undefined,
  prop: VNodeChild | null | undefined,
): VNodeChild[] => {
  const nodes = slot ? slot() : nodesOf(prop)
  // A slot or prop that renders nothing is absent (React's `slot()`).
  return toChildArray(nodes).length > 0 ? nodes : []
}

/**
 * Media container for composing a {@link CtaCard}.
 *
 * @param props - Component props (see {@link CtaCardMediaProps}).
 * @returns The media container component.
 */
export const CtaCardMedia = defineComponent({
  name: 'CtaCardMedia',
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
        { 'data-mol-id': props.dataMolId, class: cm.cn(cm.shrink0, props.className) },
        slotOrProp(slots.default, props.children),
      )
  },
})

/**
 * Body column container for composing a {@link CtaCard}.
 *
 * @param props - Component props (see {@link CtaCardBodyProps}).
 * @returns The body column component.
 */
export const CtaCardBody = defineComponent({
  name: 'CtaCardBody',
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
        { 'data-mol-id': props.dataMolId, class: cm.cn(cm.flex1, cm.stack(2), props.className) },
        slotOrProp(slots.default, props.children),
      )
  },
})

/**
 * Eyebrow label for composing a {@link CtaCard}.
 *
 * @param props - Component props (see {@link CtaCardEyebrowProps}).
 * @returns The eyebrow component.
 */
export const CtaCardEyebrow = defineComponent({
  name: 'CtaCardEyebrow',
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
          class: cm.cn(cm.textSize('xs'), cm.fontWeight('semibold'), props.className),
        },
        slotOrProp(slots.default, props.children),
      )
  },
})

/**
 * Heading element (`<h3>`) for composing a {@link CtaCard}.
 *
 * @param props - Component props (see {@link CtaCardTitleProps}).
 * @returns The heading component.
 */
export const CtaCardTitle = defineComponent({
  name: 'CtaCardTitle',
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
          class: cm.cn(cm.textSize('xl'), cm.fontWeight('bold'), props.className),
        },
        slotOrProp(slots.default, props.children),
      )
  },
})

/**
 * Description paragraph for composing a {@link CtaCard}.
 *
 * @param props - Component props (see {@link CtaCardDescriptionProps}).
 * @returns The description component.
 */
export const CtaCardDescription = defineComponent({
  name: 'CtaCardDescription',
  props: {
    children: null,
    className: String,
    dataMolId: String,
  },
  setup(props, { slots }) {
    const cm = getClassMap()
    return (): VNode =>
      h(
        'p',
        {
          'data-mol-id': props.dataMolId,
          class: props.className ? cm.cn(props.className) : undefined,
        },
        slotOrProp(slots.default, props.children),
      )
  },
})

/**
 * Call-to-action wrapper for composing a {@link CtaCard}.
 *
 * @param props - Component props (see {@link CtaCardActionsProps}).
 * @returns The actions wrapper component.
 */
export const CtaCardActions = defineComponent({
  name: 'CtaCardActions',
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
        { 'data-mol-id': props.dataMolId, class: cm.cn(cm.sp('mt', 2), props.className) },
        slotOrProp(slots.default, props.children),
      )
  },
})

/**
 * The props this component declares: every {@link CtaCardProps} field, with
 * `null`/`String` runtime validators (`null` accepts any value, so node props
 * are not restricted to one runtime type).
 */
const propsOption = {
  eyebrow: null,
  title: null,
  description: null,
  action: null,
  media: null,
  children: null,
  layout: { type: String as PropType<'vertical' | 'horizontal'>, default: 'vertical' },
  dataMolId: String,
  className: String,
} satisfies Record<keyof CtaCardProps, unknown>

/**
 * A "soft sell" card used to promote a next-step action inside a page body
 * (e.g., "Connect your bank", "Invite teammates").
 *
 * Differs from `<EmptyState>` in being positioned in a list of cards rather
 * than filling the void. Supports a horizontal layout with the media slot
 * beside the text. Node-valued props (`eyebrow`, `title`, `description`,
 * `action`, `media`) arrive as a prop or as the same-named slot.
 *
 * @param props - Component props (see {@link CtaCardProps}).
 * @returns The CTA-card component.
 */
export const CtaCard = defineComponent({
  name: 'CtaCard',
  props: propsOption,
  setup(props, { slots }) {
    const cm = getClassMap()

    return (): VNode => {
      const media = slotOrProp(slots.media, props.media)
      const eyebrow = slotOrProp(slots.eyebrow, props.eyebrow)
      const title = slotOrProp(slots.title, props.title)
      const description = slotOrProp(slots.description, props.description)
      const action = slotOrProp(slots.action, props.action)
      const defaultChildren = slotOrProp(slots.default, props.children)
      const hasLegacy =
        media.length > 0 ||
        eyebrow.length > 0 ||
        title.length > 0 ||
        description.length > 0 ||
        action.length > 0
      const showLegacy = hasLegacy || defaultChildren.length === 0
      const horizontal = props.layout === 'horizontal'
      return h(
        'section',
        {
          'data-mol-id': props.dataMolId,
          class: cm.cn(
            cm.flex({
              direction: horizontal ? 'row' : 'col',
              align: horizontal ? 'center' : 'stretch',
              gap: 'md',
            }),
            cm.sp('p', 6),
            props.className,
          ),
        },
        [
          ...(showLegacy
            ? [
                ...(media.length > 0 ? [h('div', { class: cm.shrink0 }, media)] : []),
                h('div', { class: cm.cn(cm.flex1, cm.stack(2)) }, [
                  ...(eyebrow.length > 0
                    ? [
                        h(
                          'div',
                          { class: cm.cn(cm.textSize('xs'), cm.fontWeight('semibold')) },
                          eyebrow,
                        ),
                      ]
                    : []),
                  h('h3', { class: cm.cn(cm.textSize('xl'), cm.fontWeight('bold')) }, title),
                  ...(description.length > 0 ? [h('p', {}, description)] : []),
                  ...(action.length > 0 ? [h('div', { class: cm.sp('mt', 2) }, action)] : []),
                ]),
              ]
            : []),
          ...defaultChildren,
        ],
      )
    }
  },
})
