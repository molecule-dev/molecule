/**
 * Vue dashboard / landing hero: text column on the left, optional media on the
 * right.
 *
 * Vue counterpart of `@molecule/app-page-chrome-react`'s `HeroSection` — the
 * same props (React names), the same DOM for the same input.
 *
 * @module
 */

import { defineComponent, h, type PropType, type VNode, type VNodeChild } from 'vue'

import { getClassMap } from '@molecule/app-ui'
import { toChildArray } from '@molecule/app-vue'

/**
 * Resolves a node-valued prop that may also arrive as a same-named slot: the
 * slot wins, and an absent pair contributes nothing.
 *
 * @param slot - The slot render function, when the caller passed the slot.
 * @param prop - The prop value, when the caller passed the prop.
 * @returns The nodes to render.
 */
const slotOrProp = (
  slot: (() => VNodeChild[]) | undefined,
  prop: VNodeChild | null | undefined,
): VNodeChild[] => {
  if (slot) return slot()
  return prop != null ? [prop] : []
}

/**
 * Resolves an optional slot-or-prop pair the way React's truthy `&&` guard
 * does: nothing when the prop is absent or falsy, and nothing for an empty
 * slot.
 *
 * @param slot - The slot render function, when the caller passed the slot.
 * @param prop - The prop value, when the caller passed the prop.
 * @returns The nodes to render, or null when React would render no wrapper.
 */
const optional = (
  slot: (() => VNodeChild[]) | undefined,
  prop: VNodeChild | null | undefined,
): VNodeChild[] | null => {
  if (slot) {
    const nodes = slot()
    return toChildArray(nodes).length > 0 ? nodes : null
  }
  return toChildArray(prop).length > 0 ? [prop] : null
}

/**
 * Text column wrapper for composing a {@link HeroSection}.
 *
 * @param props - Component props (see {@link HeroSectionContentProps}).
 * @returns The text column component.
 */
export const HeroSectionContent = defineComponent({
  name: 'HeroSectionContent',
  props: {
    align: {
      type: String as PropType<'start' | 'center'>,
      default: 'start',
    },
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
          class: cm.cn(
            cm.stack(4),
            cm.flex1,
            props.align === 'center' ? cm.textCenter : undefined,
            props.className,
          ),
        },
        slotOrProp(slots.default, props.children),
      )
  },
})

/**
 * Eyebrow line for composing a {@link HeroSection}.
 *
 * @param props - Component props (see {@link HeroSectionEyebrowProps}).
 * @returns The eyebrow component.
 */
export const HeroSectionEyebrow = defineComponent({
  name: 'HeroSectionEyebrow',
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
          class: cm.cn(cm.textSize('sm'), cm.fontWeight('semibold'), props.className),
        },
        slotOrProp(slots.default, props.children),
      )
  },
})

/**
 * Primary headline (`<h1>`) for composing a {@link HeroSection}.
 *
 * @param props - Component props (see {@link HeroSectionTitleProps}).
 * @returns The headline component.
 */
export const HeroSectionTitle = defineComponent({
  name: 'HeroSectionTitle',
  props: {
    children: null,
    className: String,
    dataMolId: String,
  },
  setup(props, { slots }) {
    const cm = getClassMap()
    return (): VNode =>
      h(
        'h1',
        {
          'data-mol-id': props.dataMolId,
          class: cm.cn(cm.textSize('4xl'), cm.fontWeight('bold'), props.className),
        },
        slotOrProp(slots.default, props.children),
      )
  },
})

/**
 * Supporting description paragraph for composing a {@link HeroSection}.
 *
 * @param props - Component props (see {@link HeroSectionDescriptionProps}).
 * @returns The description component.
 */
export const HeroSectionDescription = defineComponent({
  name: 'HeroSectionDescription',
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
          class: cm.cn(cm.textSize('lg'), cm.maxW('2xl'), props.className),
        },
        slotOrProp(slots.default, props.children),
      )
  },
})

/**
 * Call-to-action row for composing a {@link HeroSection}.
 *
 * @param props - Component props (see {@link HeroSectionActionsProps}).
 * @returns The actions row component.
 */
export const HeroSectionActions = defineComponent({
  name: 'HeroSectionActions',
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
          class: cm.cn(cm.flex({ align: 'center', gap: 'sm', wrap: 'wrap' }), props.className),
        },
        slotOrProp(slots.default, props.children),
      )
  },
})

/**
 * Media column wrapper for composing a {@link HeroSection}.
 *
 * @param props - Component props (see {@link HeroSectionMediaProps}).
 * @returns The media column component.
 */
export const HeroSectionMedia = defineComponent({
  name: 'HeroSectionMedia',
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
          class: cm.cn(cm.shrink0, props.className),
        },
        slotOrProp(slots.default, props.children),
      )
  },
})

/**
 * Dashboard / landing hero. Text column on the left, optional media on
 * the right. Alignment defaults to `start` for dashboards; use
 * `align="center"` for marketing-style landing heroes.
 *
 * @param props - Component props (see {@link HeroSectionProps}).
 * @returns The hero section component.
 */
export const HeroSection = defineComponent({
  name: 'HeroSection',
  props: {
    eyebrow: null,
    title: null,
    description: null,
    primaryAction: null,
    secondaryAction: null,
    media: null,
    children: null,
    align: {
      type: String as PropType<'start' | 'center'>,
      default: 'start',
    },
    className: String,
    dataMolId: String,
  },
  setup(props, { slots }) {
    const cm = getClassMap()

    return (): VNode => {
      const eyebrow = optional(slots.eyebrow, props.eyebrow)
      const title = slotOrProp(slots.title, props.title)
      const hasTitle = toChildArray(title).length > 0
      const description = optional(slots.description, props.description)
      const primaryAction = slotOrProp(slots.primaryAction, props.primaryAction)
      const secondaryAction = slotOrProp(slots.secondaryAction, props.secondaryAction)
      const actions =
        toChildArray(primaryAction).length > 0 || toChildArray(secondaryAction).length > 0
          ? [...primaryAction, ...secondaryAction]
          : null
      const media = optional(slots.media, props.media)
      const defaultChildren = optional(slots.default, props.children)
      const hasLegacy = Boolean(eyebrow || hasTitle || description || actions || media)
      const showLegacy = hasLegacy || defaultChildren === null
      return h(
        'section',
        {
          'data-mol-id': props.dataMolId,
          class: cm.cn(
            cm.flex({
              align: 'center',
              justify: showLegacy && media ? 'between' : 'start',
              gap: 'lg',
              wrap: 'wrap',
            }),
            cm.sp('py', 10),
            props.className,
          ),
        },
        [
          ...(showLegacy
            ? [
                h(
                  'div',
                  {
                    class: cm.cn(
                      cm.stack(4),
                      cm.flex1,
                      props.align === 'center' ? cm.textCenter : undefined,
                    ),
                  },
                  [
                    eyebrow
                      ? h(
                          'div',
                          { class: cm.cn(cm.textSize('sm'), cm.fontWeight('semibold')) },
                          eyebrow,
                        )
                      : null,
                    h('h1', { class: cm.cn(cm.textSize('4xl'), cm.fontWeight('bold')) }, title),
                    description
                      ? h('p', { class: cm.cn(cm.textSize('lg'), cm.maxW('2xl')) }, description)
                      : null,
                    actions
                      ? h(
                          'div',
                          { class: cm.flex({ align: 'center', gap: 'sm', wrap: 'wrap' }) },
                          actions,
                        )
                      : null,
                  ],
                ),
                media ? h('div', { class: cm.shrink0 }, media) : null,
              ]
            : []),
          ...(defaultChildren ?? []),
        ],
      )
    }
  },
})
