/**
 * Vue two- or three-row detail-page scaffold.
 *
 * Vue counterpart of `@molecule/app-detail-page-layout-react`'s
 * `DetailPageLayout` — the same props (React names), the same DOM for the
 * same input.
 *
 * @module
 */

import { defineComponent, h, type PropType, type VNode, type VNodeChild } from 'vue'

import { getClassMap } from '@molecule/app-ui'
import { toChildArray } from '@molecule/app-vue'

const SIDEBAR_WIDTH = { sm: 64, md: 80, lg: 96 } as const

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

/**
 * Two-column body row for a composed {@link DetailPageLayout}.
 *
 * @param props - Component props (see `DetailPageLayoutBodyProps`).
 * @returns The body component.
 */
export const DetailPageLayoutBody = defineComponent({
  name: 'DetailPageLayoutBody',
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
          class: cm.cn(cm.flex({ align: 'start', gap: 'lg', direction: 'row' }), props.className),
        },
        slotOrProp(slots.default, props.children),
      )
  },
})

/**
 * Main content column for a composed {@link DetailPageLayout}.
 *
 * @param props - Component props (see `DetailPageLayoutMainProps`).
 * @returns The main column component.
 */
export const DetailPageLayoutMain = defineComponent({
  name: 'DetailPageLayoutMain',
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
        [h('div', { class: cm.stack(4) }, slotOrProp(slots.default, props.children))],
      )
  },
})

/**
 * Sidebar column for a composed {@link DetailPageLayout}.
 *
 * @param props - Component props (see `DetailPageLayoutSidebarProps`).
 * @returns The sidebar component.
 */
export const DetailPageLayoutSidebar = defineComponent({
  name: 'DetailPageLayoutSidebar',
  props: {
    children: null,
    width: {
      type: String as PropType<'sm' | 'md' | 'lg'>,
      default: 'md',
    },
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
          class: props.className ? cm.cn(props.className) : undefined,
          style: {
            flexBasis: `${SIDEBAR_WIDTH[props.width] * 4}px`,
            flexShrink: 0,
          },
        },
        slotOrProp(slots.default, props.children),
      )
  },
})

/**
 * Two- or three-row detail-page scaffold.
 *
 * Layout: breadcrumb (optional), top bar (optional sticky), two-column
 * body with a main region and an optional sidebar on either side.
 * Apps fill the slots with their own cards/sections, or compose freely with
 * `children`.
 *
 * @param props - Component props (see {@link DetailPageLayoutProps}).
 * @returns The detail page layout component.
 */
export const DetailPageLayout = defineComponent({
  name: 'DetailPageLayout',
  props: {
    breadcrumb: null,
    topBar: null,
    main: null,
    sidebar: null,
    sidebarPosition: {
      type: String as PropType<'left' | 'right'>,
      default: 'right',
    },
    sidebarWidth: {
      type: String as PropType<'sm' | 'md' | 'lg'>,
      default: 'md',
    },
    children: null,
    className: String,
    dataMolId: String,
  },
  setup(props, { slots }) {
    const cm = getClassMap()

    return (): VNode => {
      const sidebarStyle = {
        flexBasis: `${SIDEBAR_WIDTH[props.sidebarWidth] * 4}px`,
        flexShrink: 0,
      }
      const mainNodes = slotOrProp(slots.main, props.main)
      const sidebarLeft = slotOrProp(slots.sidebar, props.sidebar)
      const hasSidebar = sidebarLeft.length > 0
      const hasBody = mainNodes.length > 0 || hasSidebar
      // React's two sidebar places are different elements, so moving the sidebar to the other
      // side mounts it again there. Vue's diff would move an unkeyed <aside> and keep its
      // components, so each place has its own key.
      const aside = (position: 'left' | 'right'): VNodeChild =>
        hasSidebar && props.sidebarPosition === position
          ? h('aside', { key: position, style: sidebarStyle }, sidebarLeft)
          : null
      const body: VNodeChild[] = [
        aside('left'),
        h('main', { class: cm.flex1 }, [h('div', { class: cm.stack(4) }, mainNodes)]),
        aside('right'),
      ]
      return h(
        'div',
        {
          'data-mol-id': props.dataMolId,
          class: cm.cn(cm.stack(4), props.className),
        },
        [
          ...slotOrProp(slots.breadcrumb, props.breadcrumb),
          ...slotOrProp(slots.topBar, props.topBar),
          ...(hasBody
            ? [
                h(
                  'div',
                  {
                    class: cm.cn(
                      cm.flex({
                        align: 'start',
                        gap: 'lg',
                        direction: props.sidebarPosition === 'left' ? 'row' : 'row',
                      }),
                    ),
                  },
                  body,
                ),
              ]
            : []),
          ...slotOrProp(slots.default, props.children),
        ],
      )
    }
  },
})
