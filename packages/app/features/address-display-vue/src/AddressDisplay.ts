/**
 * Vue formatted multi-line address display.
 *
 * Vue counterpart of `@molecule/app-address-display-react`'s `AddressDisplay`
 * — the same props (React names), the same ClassMap tokens, and the same DOM
 * for the same input.
 *
 * @module
 */

import { defineComponent, h, type PropType, type VNode, type VNodeChild } from 'vue'

import { getClassMap } from '@molecule/app-ui'
import { toChildArray } from '@molecule/app-vue'

import type { Address } from './types.js'

/**
 * Converts an Address object into an ordered array of non-empty display lines.
 * @param a
 * @returns The non-empty display lines, in postal order.
 */
function joinAddress(a: Address): string[] {
  const lines: string[] = []
  if (a.line1) lines.push(a.line1)
  if (a.line2) lines.push(a.line2)
  const cityState = [a.city, a.state].filter(Boolean).join(', ')
  const cityLine = [cityState, a.postalCode].filter(Boolean).join(' ')
  if (cityLine) lines.push(cityLine)
  if (a.country) lines.push(a.country)
  return lines
}

/**
 * Resolves a node-valued prop that may also arrive as a same-named slot,
 * applying React's truthiness: the slot wins when present, and a falsy
 * string prop renders nothing (React's `{expr && <…>}` branch).
 *
 * @param slot - The slot render function, when the caller passed the slot.
 * @param prop - The prop value, when the caller passed the prop.
 * @returns The children to render.
 */
const slotOrTruthy = (
  slot: (() => VNodeChild[]) | undefined,
  prop: VNodeChild | null | undefined,
): VNodeChild[] => {
  const nodes: VNodeChild[] = slot ? slot() : prop ? [prop] : []
  return toChildArray(nodes).length > 0 ? nodes : []
}

/**
 * Leading icon / avatar container for a composed {@link AddressDisplay}.
 *
 * @param props - Component props (see {@link AddressDisplayLeadingProps}).
 * @returns The leading container component.
 */
export const AddressDisplayLeading = defineComponent({
  name: 'AddressDisplayLeading',
  props: {
    children: null,
    className: String,
    dataMolId: String,
  },
  setup(props, { slots }) {
    const cm = getClassMap()
    return (): VNode => {
      const defaultChildren = slots.default
        ? slots.default()
        : props.children !== undefined && props.children !== null
          ? [props.children]
          : []
      return h(
        'div',
        { class: cm.cn(cm.shrink0, props.className), 'data-mol-id': props.dataMolId },
        defaultChildren,
      )
    }
  },
})

/**
 * Content column for a composed {@link AddressDisplay}.
 *
 * @param props - Component props (see {@link AddressDisplayBodyProps}).
 * @returns The body column component.
 */
export const AddressDisplayBody = defineComponent({
  name: 'AddressDisplayBody',
  props: {
    children: null,
    className: String,
    dataMolId: String,
  },
  setup(props, { slots }) {
    const cm = getClassMap()
    return (): VNode => {
      const defaultChildren = slots.default
        ? slots.default()
        : props.children !== undefined && props.children !== null
          ? [props.children]
          : []
      return h(
        'div',
        {
          class: cm.cn(cm.flex1, cm.stack(1), cm.textSize('sm'), props.className),
          'data-mol-id': props.dataMolId,
        },
        defaultChildren,
      )
    }
  },
})

/**
 * Name / label span for a composed {@link AddressDisplay}.
 *
 * @param props - Component props (see {@link AddressDisplayNameProps}).
 * @returns The name span component.
 */
export const AddressDisplayName = defineComponent({
  name: 'AddressDisplayName',
  props: {
    children: null,
    className: String,
    dataMolId: String,
  },
  setup(props, { slots }) {
    const cm = getClassMap()
    return (): VNode => {
      const defaultChildren = slots.default
        ? slots.default()
        : props.children !== undefined && props.children !== null
          ? [props.children]
          : []
      return h(
        'span',
        {
          class: cm.cn(cm.fontWeight('semibold'), props.className),
          'data-mol-id': props.dataMolId,
        },
        defaultChildren,
      )
    }
  },
})

/**
 * Address lines container (`<address>`) for a composed {@link AddressDisplay}.
 *
 * @param props - Component props (see {@link AddressDisplayLinesProps}).
 * @returns The address lines component.
 */
export const AddressDisplayLines = defineComponent({
  name: 'AddressDisplayLines',
  props: {
    children: null,
    className: String,
    dataMolId: String,
  },
  setup(props, { slots }) {
    const cm = getClassMap()
    return (): VNode => {
      const defaultChildren = slots.default
        ? slots.default()
        : props.children !== undefined && props.children !== null
          ? [props.children]
          : []
      return h(
        'address',
        {
          class: cm.cn(cm.stack(0), props.className),
          style: { fontStyle: 'normal' },
          'data-mol-id': props.dataMolId,
        },
        defaultChildren,
      )
    }
  },
})

/**
 * Trailing actions container for a composed {@link AddressDisplay}.
 *
 * @param props - Component props (see {@link AddressDisplayActionsProps}).
 * @returns The actions container component.
 */
export const AddressDisplayActions = defineComponent({
  name: 'AddressDisplayActions',
  props: {
    children: null,
    className: String,
    dataMolId: String,
  },
  setup(props, { slots }) {
    const cm = getClassMap()
    return (): VNode => {
      const defaultChildren = slots.default
        ? slots.default()
        : props.children !== undefined && props.children !== null
          ? [props.children]
          : []
      return h(
        'div',
        { class: cm.cn(cm.shrink0, props.className), 'data-mol-id': props.dataMolId },
        defaultChildren,
      )
    }
  },
})

/**
 * Formatted multi-line address display with optional name, phone, leading
 * slot, and right-side actions. Set `inline` to render all fields on a single
 * line (e.g., in a table cell). Compose freely with `children` and the
 * `AddressDisplay*` sub-components, or pass legacy props.
 *
 * The name, leading and actions are node-valued props: pass them as a prop or
 * as the same-named slot — both work.
 *
 * @param props - Component props (see {@link AddressDisplayProps}).
 * @returns The address display component.
 */
export const AddressDisplay = defineComponent({
  name: 'AddressDisplay',
  props: {
    address: { type: Object as PropType<Address>, default: undefined },
    name: null,
    phone: { type: String, default: undefined },
    leading: null,
    actions: null,
    inline: { type: Boolean, default: undefined },
    children: null,
    className: { type: String, default: undefined },
  },
  setup(props, { slots }) {
    const cm = getClassMap()

    return (): VNode => {
      const lines = props.address ? joinAddress(props.address) : []
      const body = props.inline
        ? h('span', lines.join(', '))
        : h(
            'address',
            { style: { fontStyle: 'normal' } },
            lines.map((line) => h('span', { style: { display: 'block' } }, line)),
          )
      const name = slotOrTruthy(slots.name, props.name)
      const hasBody = props.address !== undefined || name.length > 0 || Boolean(props.phone)
      const defaultChildren = slots.default
        ? slots.default()
        : props.children !== undefined && props.children !== null
          ? [props.children]
          : []
      return h('div', { class: cm.cn(cm.flex({ align: 'start', gap: 'sm' }), props.className) }, [
        ...slotOrTruthy(slots.leading, props.leading),
        ...(hasBody
          ? [
              h('div', { class: cm.cn(cm.flex1, cm.stack(1), cm.textSize('sm')) }, [
                ...(name.length > 0 ? [h('span', { class: cm.fontWeight('semibold') }, name)] : []),
                ...(props.address ? [body] : []),
                ...(props.phone
                  ? [h('a', { href: `tel:${props.phone}`, class: cm.link }, props.phone)]
                  : []),
              ]),
            ]
          : []),
        ...slotOrTruthy(slots.actions, props.actions),
        ...defaultChildren,
      ])
    }
  },
})
