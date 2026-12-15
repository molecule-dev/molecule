/**
 * Vue table top-chrome toolbar.
 *
 * Vue counterpart of `@molecule/app-data-table-ui-react`'s `TableToolbar` — the
 * same props (React names), the same ClassMap tokens, and the same DOM for the
 * same input.
 *
 * @module
 */

import { defineComponent, h, type PropType, type VNode, type VNodeChild } from 'vue'

import { getClassMap } from '@molecule/app-ui'
import { toChildArray } from '@molecule/app-vue'

/** The props a node-valued field accepts as a plain string, so text is not type-checked away. */
const NODE_PROP = [Object, String] as PropType<VNodeChild>

/**
 * Resolves a node-valued prop that may also arrive as a same-named slot: the
 * slot wins, and a value Vue renders as nothing (`undefined`, `null`, `''`,
 * `false`, or an empty list) contributes no node.
 *
 * @param slot - The slot render function, when the caller passed the slot.
 * @param prop - The prop value, when the caller passed the prop.
 * @returns The children to render.
 */
const slotOrProp = (
  slot: (() => VNodeChild[]) | undefined,
  prop: VNodeChild | null | undefined,
): VNodeChild[] => {
  const nodes: VNodeChild[] = slot
    ? slot()
    : prop === undefined || prop === null || prop === '' || prop === false
      ? []
      : [prop]
  return toChildArray(nodes).length > 0 ? nodes : []
}

/**
 * Horizontal top-bar row for a composed {@link TableToolbar}.
 *
 * @param props - Component props (see `TableToolbarRowProps`).
 * @returns The toolbar row component.
 */
export const TableToolbarRow = defineComponent({
  name: 'TableToolbarRow',
  props: {
    children: { type: NODE_PROP, default: undefined },
    className: { type: String as PropType<string | undefined>, default: undefined },
    dataMolId: { type: String as PropType<string | undefined>, default: undefined },
  },
  setup(props, { slots }) {
    const cm = getClassMap()
    return (): VNode =>
      h(
        'div',
        {
          'data-mol-id': props.dataMolId,
          class: cm.cn(
            cm.flex({ justify: 'between', align: 'center', gap: 'sm', wrap: 'wrap' }),
            props.className,
          ),
        },
        slotOrProp(slots.default, props.children),
      )
  },
})

/**
 * Inline group of controls for a composed {@link TableToolbar}.
 *
 * @param props - Component props (see `TableToolbarGroupProps`).
 * @returns The toolbar group component.
 */
export const TableToolbarGroup = defineComponent({
  name: 'TableToolbarGroup',
  props: {
    children: { type: NODE_PROP, default: undefined },
    className: { type: String as PropType<string | undefined>, default: undefined },
    dataMolId: { type: String as PropType<string | undefined>, default: undefined },
  },
  setup(props, { slots }) {
    const cm = getClassMap()
    return (): VNode =>
      h(
        'div',
        {
          'data-mol-id': props.dataMolId,
          class: cm.cn(cm.flex({ align: 'center', gap: 'sm' }), props.className),
        },
        slotOrProp(slots.default, props.children),
      )
  },
})

/**
 * Table top-chrome row with left/right slots and an optional bottom sub-row for
 * active filter chips or tabs. Sits above the table.
 *
 * @param props - Component props (see `TableToolbarProps`).
 * @returns The toolbar component.
 */
export const TableToolbar = defineComponent({
  name: 'TableToolbar',
  props: {
    /** Left-aligned content (a node may arrive as the `left` slot). */
    left: { type: NODE_PROP, default: undefined },
    /** Right-aligned actions (a node may arrive as the `right` slot). */
    right: { type: NODE_PROP, default: undefined },
    /** Optional full-width filter row below the main row (a node may arrive as the `below` slot). */
    below: { type: NODE_PROP, default: undefined },
    /** Composed toolbar content — the default slot. */
    children: { type: NODE_PROP, default: undefined },
    /** Extra classes. */
    className: { type: String as PropType<string | undefined>, default: undefined },
  },
  setup(props, { slots }) {
    const cm = getClassMap()

    return (): VNode => {
      const leftNodes = slotOrProp(slots.left, props.left)
      const rightNodes = slotOrProp(slots.right, props.right)
      const defaultChildren = slotOrProp(slots.default, props.children)
      const hasLegacy = leftNodes.length > 0 || rightNodes.length > 0
      const hasChildren = defaultChildren.length > 0
      return h('div', { class: cm.cn(cm.stack(2), props.className) }, [
        ...(hasLegacy || !hasChildren
          ? [
              h(
                'div',
                {
                  class: cm.flex({ justify: 'between', align: 'center', gap: 'sm', wrap: 'wrap' }),
                },
                [
                  h('div', { class: cm.flex({ align: 'center', gap: 'sm' }) }, leftNodes),
                  h('div', { class: cm.flex({ align: 'center', gap: 'sm' }) }, rightNodes),
                ],
              ),
            ]
          : []),
        ...slotOrProp(slots.below, props.below),
        ...defaultChildren,
      ])
    }
  },
})
