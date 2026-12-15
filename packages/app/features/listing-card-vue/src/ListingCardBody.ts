/**
 * Vue listing card body — the Vue counterpart of
 * `@molecule/app-listing-card-react`'s `ListingCardBody`: the same props (React
 * names), the same ClassMap tokens and the same DOM for the same input.
 *
 * @module
 */

import { defineComponent, h, type VNode } from 'vue'

import { getClassMap } from '@molecule/app-ui'

import { slotOrProp } from './slots.js'

/**
 * Title heading region of a {@link ListingCardBody}.
 *
 * @param props - Component props (see {@link ListingCardTitleProps}).
 * @returns The title heading component.
 */
export const ListingCardTitle = defineComponent({
  name: 'ListingCardTitle',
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
          class: cm.cn(cm.textSize('base'), cm.fontWeight('semibold'), props.className),
        },
        slotOrProp(slots.default, props.children),
      )
  },
})

/**
 * Secondary subtitle line of a {@link ListingCardBody}.
 *
 * @param props - Component props (see {@link ListingCardSubtitleProps}).
 * @returns The subtitle line component.
 */
export const ListingCardSubtitle = defineComponent({
  name: 'ListingCardSubtitle',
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
          class: cm.cn(cm.textSize('sm'), props.className),
        },
        slotOrProp(slots.default, props.children),
      )
  },
})

/**
 * Price or primary metric line of a {@link ListingCardBody}.
 *
 * @param props - Component props (see {@link ListingCardPriceProps}).
 * @returns The price line component.
 */
export const ListingCardPrice = defineComponent({
  name: 'ListingCardPrice',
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
          class: cm.cn(cm.textSize('lg'), cm.fontWeight('bold'), props.className),
        },
        slotOrProp(slots.default, props.children),
      )
  },
})

/**
 * Metadata row of a {@link ListingCardBody}.
 *
 * @param props - Component props (see {@link ListingCardMetaProps}).
 * @returns The metadata row component.
 */
export const ListingCardMeta = defineComponent({
  name: 'ListingCardMeta',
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
 * Body of a `<ListingCard>` — title / subtitle / price / meta rows stacked, or
 * composed directly with `children` and {@link ListingCardTitle} /
 * {@link ListingCardSubtitle} / {@link ListingCardPrice} /
 * {@link ListingCardMeta}. Every optional row renders only when its prop or
 * same-named slot carries something, exactly as React's `{node && …}`
 * conditions do.
 *
 * @param props - Component props (see {@link ListingCardBodyProps}).
 * @returns The listing card body component.
 */
export const ListingCardBody = defineComponent({
  name: 'ListingCardBody',
  props: {
    children: null,
    title: null,
    subtitle: null,
    price: null,
    meta: null,
    className: String,
  },
  setup(props, { slots }) {
    const cm = getClassMap()

    return (): VNode => {
      const content = slotOrProp(slots.default, props.children)
      const title = slotOrProp(slots.title, props.title)
      const subtitle = slotOrProp(slots.subtitle, props.subtitle)
      const price = slotOrProp(slots.price, props.price)
      const meta = slotOrProp(slots.meta, props.meta)
      const hasChildren = content.length > 0
      const showTitle = !hasChildren || title.length > 0

      return h('div', { class: cm.cn(cm.stack(1), cm.sp('p', 3), props.className) }, [
        ...(showTitle
          ? [h('h3', { class: cm.cn(cm.textSize('base'), cm.fontWeight('semibold')) }, title)]
          : []),
        ...(subtitle.length > 0 ? [h('p', { class: cm.textSize('sm') }, subtitle)] : []),
        ...(price.length > 0
          ? [h('p', { class: cm.cn(cm.textSize('lg'), cm.fontWeight('bold')) }, price)]
          : []),
        ...(meta.length > 0
          ? [h('div', { class: cm.flex({ align: 'center', gap: 'sm', wrap: 'wrap' }) }, meta)]
          : []),
        ...content,
      ])
    }
  },
})
