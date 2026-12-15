/**
 * Vue financial ticker row: symbol + price + change% + optional icon,
 * sparkline and meta.
 *
 * Vue counterpart of `@molecule/app-ticker-row-react`'s `TickerRow` — the
 * same props (React names), the same DOM for the same input, and the same
 * i18n keys.
 *
 * @module
 */

import { defineComponent, h, type PropType, useId, type VNode, type VNodeChild } from 'vue'

import { getClassMap } from '@molecule/app-ui'
import { toChildArray, useLocale, useTranslation } from '@molecule/app-vue'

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
  if (slot) return slot()
  return prop != null ? [prop] : []
}

/** Leading icon or logo region of a ticker row. */
export const TickerRowIcon = defineComponent({
  name: 'TickerRowIcon',
  props: { children: null, className: String, dataMolId: String },
  setup(props, { slots }) {
    const cm = getClassMap()
    return (): VNode =>
      h(
        'div',
        { class: cm.cn(cm.shrink0, props.className), 'data-mol-id': props.dataMolId },
        slots.default ? slots.default() : toChildArray(props.children as VNodeChild),
      )
  },
})

/** Flexible column holding the ticker symbol and full name. */
export const TickerRowBody = defineComponent({
  name: 'TickerRowBody',
  props: { children: null, className: String, dataMolId: String },
  setup(props, { slots }) {
    const cm = getClassMap()
    return (): VNode =>
      h(
        'div',
        { class: cm.cn(cm.flex1, cm.stack(0), props.className), 'data-mol-id': props.dataMolId },
        slots.default ? slots.default() : toChildArray(props.children as VNodeChild),
      )
  },
})

/** Bold ticker symbol text inside {@link TickerRowBody}. */
export const TickerRowSymbol = defineComponent({
  name: 'TickerRowSymbol',
  props: { children: null, className: String, dataMolId: String },
  setup(props, { slots }) {
    const cm = getClassMap()
    return (): VNode =>
      h(
        'span',
        {
          class: cm.cn(cm.textSize('sm'), cm.fontWeight('bold'), props.className),
          'data-mol-id': props.dataMolId,
        },
        slots.default ? slots.default() : toChildArray(props.children as VNodeChild),
      )
  },
})

/** Secondary asset name text inside {@link TickerRowBody}. */
export const TickerRowName = defineComponent({
  name: 'TickerRowName',
  props: { children: null, className: String, dataMolId: String },
  setup(props, { slots }) {
    const cm = getClassMap()
    return (): VNode =>
      h(
        'span',
        { class: cm.cn(cm.textSize('xs'), props.className), 'data-mol-id': props.dataMolId },
        slots.default ? slots.default() : toChildArray(props.children as VNodeChild),
      )
  },
})

/** Non-shrinking container for a sparkline chart. */
export const TickerRowSparkline = defineComponent({
  name: 'TickerRowSparkline',
  props: { children: null, className: String, dataMolId: String },
  setup(props, { slots }) {
    const cm = getClassMap()
    return (): VNode =>
      h(
        'div',
        { class: cm.cn(cm.shrink0, props.className), 'data-mol-id': props.dataMolId },
        slots.default ? slots.default() : toChildArray(props.children as VNodeChild),
      )
  },
})

/** Centered stack holding the price and change indicator. */
export const TickerRowQuote = defineComponent({
  name: 'TickerRowQuote',
  props: { children: null, className: String, dataMolId: String },
  setup(props, { slots }) {
    const cm = getClassMap()
    return (): VNode =>
      h(
        'div',
        {
          class: cm.cn(cm.textCenter, cm.stack(0), props.className),
          'data-mol-id': props.dataMolId,
        },
        slots.default ? slots.default() : toChildArray(props.children as VNodeChild),
      )
  },
})

/** Current price readout inside {@link TickerRowQuote}. */
export const TickerRowPrice = defineComponent({
  name: 'TickerRowPrice',
  props: { children: null, className: String, dataMolId: String },
  setup(props, { slots }) {
    const cm = getClassMap()
    return (): VNode =>
      h(
        'span',
        {
          class: cm.cn(cm.textSize('sm'), cm.fontWeight('semibold'), props.className),
          'data-mol-id': props.dataMolId,
        },
        slots.default ? slots.default() : toChildArray(props.children as VNodeChild),
      )
  },
})

/** Period change indicator inside {@link TickerRowQuote}. */
export const TickerRowChange = defineComponent({
  name: 'TickerRowChange',
  props: { children: null, className: String, dataMolId: String },
  setup(props, { slots }) {
    const cm = getClassMap()
    return (): VNode =>
      h(
        'span',
        {
          class: cm.cn(cm.textSize('xs'), cm.fontWeight('semibold'), props.className),
          'data-mol-id': props.dataMolId,
        },
        slots.default ? slots.default() : toChildArray(props.children as VNodeChild),
      )
  },
})

/** Trailing metadata or action region raised above the row's open button. */
export const TickerRowMeta = defineComponent({
  name: 'TickerRowMeta',
  props: { children: null, className: String, dataMolId: String },
  setup(props, { slots }) {
    const cm = getClassMap()
    return (): VNode =>
      h(
        'div',
        {
          class: cm.cn(cm.textSize('xs'), cm.shrink0, cm.position('relative'), props.className),
          'data-mol-id': props.dataMolId,
        },
        slots.default ? slots.default() : toChildArray(props.children as VNodeChild),
      )
  },
})

/**
 * Financial ticker row — symbol + price + change% + optional sparkline.
 * Use for crypto trackers, stock watchlists, market dashboards. `changePct`
 * drives the ▲/▼/– direction and the theme's success/error text tokens
 * (`cm.textSuccess` / `cm.textError`); `price` and `meta` are opaque display
 * nodes — the app owns formatting, and the default percentage text comes from
 * `Intl.NumberFormat` in the app's active locale. While `onClick` is set the
 * whole row is clickable through a transparent native button laid over it,
 * named by the symbol; the inner controls (the `meta` slot) sit above that
 * button and keep their own clicks. A native button turns Enter and Space
 * into the same click itself.
 *
 * @param props - Component props (see {@link TickerRowProps}).
 * @returns The ticker row component.
 */
export const TickerRow = defineComponent({
  name: 'TickerRow',
  props: {
    children: null,
    symbol: null,
    name: null,
    icon: null,
    price: null,
    changePct: {
      type: Number,
      default: undefined,
    },
    changeDisplay: null,
    sparkline: null,
    meta: null,
    onClick: {
      type: Function as PropType<() => void>,
      default: undefined,
    },
    className: { type: String, default: undefined },
  },
  setup(props, { slots }) {
    const cm = getClassMap()
    const { t } = useTranslation()
    // Read in the render function, so the formatted percentage follows a
    // locale switch (React's `useLocale()`).
    const locale = useLocale()
    /** The id that names the open button (Vue's `useId`), on the symbol. */
    const nameId = useId()

    return (): VNode => {
      const defaultChildren = toChildArray(
        slots.default ? slots.default() : (props.children as VNodeChild | null | undefined),
      )
      const hasChildren = defaultChildren.length > 0
      const hasChangePct = props.changePct !== undefined && Number.isFinite(props.changePct)
      const positive = hasChangePct && props.changePct! > 0
      const negative = hasChangePct && props.changePct! < 0
      const colorClass = positive ? cm.textSuccess : negative ? cm.textError : undefined
      const arrow = positive ? '▲' : negative ? '▼' : '–'
      const directionLabel = positive
        ? t('tickerRow.change.up', {}, { defaultValue: 'Up' })
        : negative
          ? t('tickerRow.change.down', {}, { defaultValue: 'Down' })
          : t('tickerRow.change.flat', {}, { defaultValue: 'Unchanged' })
      // React's `changeDisplay ?? Intl…format(changePct / 100)`: a defined
      // display wins, else the percentage in the app's active locale (the pair
      // is never both absent when this renders).
      const changeText =
        props.changeDisplay ??
        (hasChangePct
          ? new Intl.NumberFormat(locale.value, {
              style: 'percent',
              minimumFractionDigits: 2,
              maximumFractionDigits: 2,
            }).format(props.changePct! / 100)
          : '')
      const icon = slotOrProp(slots.icon, props.icon as VNodeChild | null | undefined)
      const symbol = toChildArray(
        slotOrProp(slots.symbol, props.symbol as VNodeChild | null | undefined),
      )
      const name = toChildArray(slotOrProp(slots.name, props.name as VNodeChild | null | undefined))
      const price = toChildArray(
        slotOrProp(slots.price, props.price as VNodeChild | null | undefined),
      )
      const sparkline = slotOrProp(
        slots.sparkline,
        props.sparkline as VNodeChild | null | undefined,
      )
      const meta = slotOrProp(slots.meta, props.meta as VNodeChild | null | undefined)
      const hasIdentity = symbol.length > 0 || name.length > 0
      const showIdentity = !hasChildren || hasIdentity
      const showPricing =
        !hasChildren || price.length > 0 || props.changeDisplay !== undefined || hasChangePct
      const contentId =
        props.onClick && hasChildren && !hasIdentity ? `${nameId}-content` : undefined
      const children: VNodeChild[] = []

      // The row's open action: an empty, transparent native button covering
      // the whole row (Enter / Space activate it natively), named by the
      // symbol. A sibling of the row's other content, not their wrapper.
      if (props.onClick) {
        children.push(
          h('button', {
            type: 'button',
            'aria-labelledby': contentId ?? nameId,
            'data-mol-id': 'ticker-row-open',
            onClick: () => props.onClick?.(),
            class: cm.cn(cm.position('absolute'), cm.inset0, cm.cursorPointer),
            style: { background: 'transparent', border: 'none', padding: '0px' },
          }),
        )
      }

      children.push(
        ...(toChildArray(icon).length > 0 ? [h('div', { class: cm.shrink0 }, icon)] : []),
        ...(showIdentity
          ? [
              h('div', { class: cm.cn(cm.flex1, cm.stack(0)) }, [
                // The id names the open button (React's `aria-labelledby`).
                h(
                  'span',
                  {
                    id: props.onClick ? nameId : undefined,
                    class: cm.cn(cm.textSize('sm'), cm.fontWeight('bold')),
                  },
                  symbol,
                ),
                ...(name.length > 0 ? [h('span', { class: cm.textSize('xs') }, name)] : []),
              ]),
            ]
          : []),
        ...(toChildArray(sparkline).length > 0 ? [h('div', { class: cm.shrink0 }, sparkline)] : []),
        ...(showPricing
          ? [
              h('div', { class: cm.cn(cm.textCenter, cm.stack(0)) }, [
                h('span', { class: cm.cn(cm.textSize('sm'), cm.fontWeight('semibold')) }, price),
                ...(props.changeDisplay !== undefined || hasChangePct
                  ? [
                      h(
                        'span',
                        { class: cm.cn(cm.textSize('xs'), cm.fontWeight('semibold'), colorClass) },
                        [
                          h('span', { 'aria-hidden': 'true' }, arrow),
                          // The direction in words for screen readers; the arrow is
                          // read aloud as a glyph otherwise.
                          h('span', { class: cm.cn(cm.srOnly) }, directionLabel),
                          ' ',
                          changeText,
                        ],
                      ),
                    ]
                  : []),
              ]),
            ]
          : []),
        // Raised above the open button in its positioned wrapper while the row
        // is clickable, so a click on its content lands here and keeps its own
        // clicks.
        ...(toChildArray(meta).length > 0
          ? [
              h(
                'div',
                {
                  class: cm.cn(
                    cm.textSize('xs'),
                    cm.shrink0,
                    props.onClick ? cm.position('relative') : undefined,
                  ),
                },
                meta,
              ),
            ]
          : []),
        ...defaultChildren,
      )

      return h(
        'div',
        {
          id: contentId,
          class: cm.cn(
            cm.flex({ align: 'center', gap: 'sm' }),
            cm.sp('py', 2),
            props.onClick ? cm.position('relative') : undefined,
            props.className,
          ),
        },
        children,
      )
    }
  },
})
