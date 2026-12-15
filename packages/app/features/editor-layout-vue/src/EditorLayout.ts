/**
 * Vue editor layout: sticky top bar → main canvas → optional side panel.
 *
 * Vue counterpart of `@molecule/app-editor-layout-react`'s `EditorLayout` —
 * the same props (React names), the same DOM for the same input.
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
 * @returns The children to render.
 */
const slotOrProp = (
  slot: (() => VNodeChild[]) | undefined,
  prop: VNodeChild | null | undefined,
): VNodeChild[] => {
  const nodes: VNodeChild[] = slot ? slot() : prop != null ? [prop] : []
  // A slot or prop that renders nothing is absent (React's `slot()`).
  return toChildArray(nodes).length > 0 ? nodes : []
}

/** The sticky bar's inline style, exactly as React writes it. */
const BAR_STYLE = { position: 'sticky', top: 0, zIndex: 10 } as const

/**
 * Sticky top-bar region for composing an {@link EditorLayout}.
 *
 * @param props - Component props (see {@link EditorLayoutTopBarProps}).
 * @returns The top-bar component.
 */
export const EditorLayoutTopBar = defineComponent({
  name: 'EditorLayoutTopBar',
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
          class: props.className ? cm.cn(props.className) : undefined,
          style: BAR_STYLE,
        },
        slotOrProp(slots.default, props.children),
      )
  },
})

/**
 * Flex row body container for composing an {@link EditorLayout}'s canvas and side panel.
 *
 * @param props - Component props (see {@link EditorLayoutBodyProps}).
 * @returns The body container component.
 */
export const EditorLayoutBody = defineComponent({
  name: 'EditorLayoutBody',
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
          class: cm.cn(cm.flex({ align: 'stretch' }), cm.flex1, props.className),
        },
        slotOrProp(slots.default, props.children),
      )
  },
})

/**
 * Main editing canvas region (`<main>`) for composing an {@link EditorLayout}.
 *
 * @param props - Component props (see {@link EditorLayoutCanvasProps}).
 * @returns The canvas container component.
 */
export const EditorLayoutCanvas = defineComponent({
  name: 'EditorLayoutCanvas',
  props: {
    children: null,
    className: String,
    dataMolId: String,
  },
  setup(props, { slots }) {
    const cm = getClassMap()
    return (): VNode =>
      h(
        'main',
        {
          'data-mol-id': props.dataMolId,
          class: cm.cn(cm.flex1, props.className),
        },
        slotOrProp(slots.default, props.children),
      )
  },
})

/**
 * Collapsible side-panel region (`<aside>`) for composing an {@link EditorLayout}.
 *
 * @param props - Component props (see {@link EditorLayoutSidePanelProps}).
 * @returns The side panel container component.
 */
export const EditorLayoutSidePanel = defineComponent({
  name: 'EditorLayoutSidePanel',
  props: {
    children: null,
    className: String,
    dataMolId: String,
  },
  setup(props, { slots }) {
    const cm = getClassMap()
    return (): VNode =>
      h(
        'aside',
        {
          'data-mol-id': props.dataMolId,
          class: cm.cn(cm.shrink0, props.className),
        },
        slotOrProp(slots.default, props.children),
      )
  },
})

/**
 * Three-region editor scaffold: sticky top bar + main canvas + optional
 * collapsible side panel.
 *
 * Used by blog post editors, product-listing editors, chatbot flow editors,
 * design canvases, etc. Node props (`topBar`, `canvas`, `sidePanel`) arrive as
 * a prop AND a same-named slot; components accept either.
 *
 * @param props - Component props (see {@link EditorLayoutProps}).
 * @returns The editor layout component.
 */
export const EditorLayout = defineComponent({
  name: 'EditorLayout',
  props: {
    topBar: null,
    canvas: null,
    sidePanel: null,
    sidePanelPosition: {
      type: String as PropType<'left' | 'right'>,
      default: 'right',
    },
    sidePanelOpen: { type: Boolean, default: true },
    children: null,
    className: String,
    dataMolId: String,
  },
  setup(props, { slots }) {
    const cm = getClassMap()

    return (): VNode => {
      const topBar = slotOrProp(slots.topBar, props.topBar)
      const canvas = slotOrProp(slots.canvas, props.canvas)
      const panel = slotOrProp(slots.sidePanel, props.sidePanel)
      const defaultChildren = slotOrProp(slots.default, props.children)
      const hasLegacy = topBar.length > 0 || canvas.length > 0 || panel.length > 0
      const showLegacy = hasLegacy || defaultChildren.length === 0
      const showPanel = panel.length > 0 && props.sidePanelOpen
      const position = props.sidePanelPosition
      return h(
        'div',
        {
          'data-mol-id': props.dataMolId,
          class: cm.cn(cm.flex({ direction: 'col' }), cm.h('screen'), props.className),
        },
        [
          ...(showLegacy
            ? [
                h('div', { style: BAR_STYLE }, topBar),
                // React renders the panel in one of two places, so moving it to the other side mounts
                // it again there. Vue's diff would move an unkeyed <aside> and keep its components, so
                // each place has its own key.
                h('div', { class: cm.cn(cm.flex({ align: 'stretch' }), cm.flex1) }, [
                  showPanel && position === 'left'
                    ? h('aside', { key: 'left', class: cm.shrink0 }, panel)
                    : null,
                  h('main', { class: cm.flex1 }, canvas),
                  showPanel && position === 'right'
                    ? h('aside', { key: 'right', class: cm.shrink0 }, panel)
                    : null,
                ]),
              ]
            : []),
          ...defaultChildren,
        ],
      )
    }
  },
})
