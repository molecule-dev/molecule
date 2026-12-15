/**
 * Vue `ChartCard` — the Vue counterpart of
 * `@molecule/app-chart-wrapper-react`'s `ChartCard`: the same props (React
 * names), the same ClassMap tokens and the same DOM for the same input.
 *
 * @module
 */

import { defineComponent, h, type PropType, toRaw, type VNode, type VNodeChild } from 'vue'

import { getClassMap } from '@molecule/app-ui'
import { Card } from '@molecule/app-ui-vue'
import { toChildArray } from '@molecule/app-vue'

import type { ChartCardProps } from './types.js'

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
  // A node passed through reactive state reads as a proxy; Vue writes `el`
  // onto every VNode it mounts, which would re-trigger the reading render.
  const value = slot ? slot() : prop == null ? [] : toRaw(prop)
  const nodes = Array.isArray(value) ? value : [value]
  // A slot or prop that renders nothing is absent (React's `slot()`).
  return toChildArray(nodes).length > 0 ? nodes : []
}

/**
 * Whether a resolved node list renders: React's `description && …` renders
 * nothing for `null`, `undefined`, `false`, the empty string and an empty slot.
 *
 * @param nodes - The resolved child nodes.
 * @returns True when the region renders.
 */
const renders = (nodes: VNodeChild[]): boolean => nodes.length > 0

/**
 * Resolves default slot children or a `children` prop fallback.
 *
 * @param slot - The default slot render function.
 * @param prop - The `children` prop value.
 * @returns The children array.
 */
const defaultChildrenOf = (
  slot: (() => VNodeChild[]) | undefined,
  prop: VNodeChild | null | undefined,
): VNodeChild[] => (slot ? slot() : prop !== undefined && prop !== null ? [toRaw(prop)] : [])

/**
 * Composable header row inside a {@link ChartCard}.
 *
 * @param props - Component props (see {@link ChartCardHeaderProps}).
 * @returns The header component.
 */
export const ChartCardHeader = defineComponent({
  name: 'ChartCardHeader',
  props: { children: null, className: String, dataMolId: String },
  setup(props, { slots }) {
    const cm = getClassMap()
    return (): VNode =>
      h(
        'header',
        {
          class: cm.cn(cm.flex({ justify: 'between', align: 'start', gap: 'sm' }), props.className),
          'data-mol-id': props.dataMolId,
        },
        defaultChildrenOf(slots.default, props.children),
      )
  },
})

/**
 * Composable title heading inside a {@link ChartCard}.
 *
 * @param props - Component props (see {@link ChartCardTitleProps}).
 * @returns The title component.
 */
export const ChartCardTitle = defineComponent({
  name: 'ChartCardTitle',
  props: { children: null, className: String, dataMolId: String },
  setup(props, { slots }) {
    const cm = getClassMap()
    return (): VNode =>
      h(
        'h3',
        {
          class: cm.cn(cm.textSize('base'), cm.fontWeight('semibold'), props.className),
          'data-mol-id': props.dataMolId,
        },
        defaultChildrenOf(slots.default, props.children),
      )
  },
})

/**
 * Composable supporting description inside a {@link ChartCard}.
 *
 * @param props - Component props (see {@link ChartCardDescriptionProps}).
 * @returns The description component.
 */
export const ChartCardDescription = defineComponent({
  name: 'ChartCardDescription',
  props: { children: null, className: String, dataMolId: String },
  setup(props, { slots }) {
    const cm = getClassMap()
    return (): VNode =>
      h(
        'p',
        {
          class: cm.cn(cm.textSize('sm'), props.className),
          'data-mol-id': props.dataMolId,
        },
        defaultChildrenOf(slots.default, props.children),
      )
  },
})

/**
 * Composable right-aligned actions container inside a {@link ChartCardHeader}.
 *
 * @param props - Component props (see {@link ChartCardActionsProps}).
 * @returns The actions component.
 */
export const ChartCardActions = defineComponent({
  name: 'ChartCardActions',
  props: { children: null, className: String, dataMolId: String },
  setup(props, { slots }) {
    const cm = getClassMap()
    return (): VNode =>
      h(
        'div',
        {
          class: cm.cn(cm.flex({ align: 'center', gap: 'sm' }), props.className),
          'data-mol-id': props.dataMolId,
        },
        defaultChildrenOf(slots.default, props.children),
      )
  },
})

/**
 * Composable KPI summary strip inside a {@link ChartCard}.
 *
 * @param props - Component props (see {@link ChartCardSummaryProps}).
 * @returns The summary component.
 */
export const ChartCardSummary = defineComponent({
  name: 'ChartCardSummary',
  props: { children: null, className: String, dataMolId: String },
  setup(props, { slots }) {
    const cm = getClassMap()
    return (): VNode =>
      h(
        'div',
        {
          class: cm.cn(cm.flex({ align: 'center', gap: 'md', wrap: 'wrap' }), props.className),
          'data-mol-id': props.dataMolId,
        },
        defaultChildrenOf(slots.default, props.children),
      )
  },
})

/**
 * Composable chart plot container inside a {@link ChartCard}, preserving a minimum height.
 *
 * @param props - Component props (see {@link ChartCardBodyProps}).
 * @returns The body component.
 */
export const ChartCardBody = defineComponent({
  name: 'ChartCardBody',
  props: {
    children: null,
    minChartHeight: { type: Number, default: 240 },
    className: String,
    dataMolId: String,
  },
  setup(props, { slots }) {
    const cm = getClassMap()
    return (): VNode =>
      h(
        'div',
        {
          class: props.className ? cm.cn(props.className) : undefined,
          style: { minHeight: `${props.minChartHeight}px` },
          'data-mol-id': props.dataMolId,
        },
        defaultChildrenOf(slots.default, props.children),
      )
  },
})

/**
 * Composable footer container inside a {@link ChartCard}.
 *
 * @param props - Component props (see {@link ChartCardFooterProps}).
 * @returns The footer component.
 */
export const ChartCardFooter = defineComponent({
  name: 'ChartCardFooter',
  props: { children: null, className: String, dataMolId: String },
  setup(props, { slots }) {
    const cm = getClassMap()
    return (): VNode =>
      h(
        'div',
        {
          class: props.className ? cm.cn(props.className) : undefined,
          'data-mol-id': props.dataMolId,
        },
        defaultChildrenOf(slots.default, props.children),
      )
  },
})

/**
 * Uniform chrome around a chart rendering — header + actions + optional
 * summary strip + chart body + optional footer.
 *
 * The chart library itself comes from the `@molecule/app-charts` bond; this
 * package only provides the surrounding container.
 *
 * @param props - Component props (see {@link ChartCardProps}).
 * @returns The chart card component.
 */
export const ChartCard = defineComponent({
  name: 'ChartCard',
  props: {
    title: null,
    description: null,
    actions: null,
    summary: null,
    footer: null,
    children: null,
    minChartHeight: Number as PropType<ChartCardProps['minChartHeight']>,
    className: String,
    dataMolId: String,
  },
  setup(props, { slots }) {
    const cm = getClassMap()

    return (): VNode => {
      const titleNodes = slotOrProp(slots.title, props.title)
      const hasTitle = renders(titleNodes)
      const description = slotOrProp(slots.description, props.description)
      const actions = slotOrProp(slots.actions, props.actions)
      const summary = slotOrProp(slots.summary, props.summary)
      const footer = slotOrProp(slots.footer, props.footer)
      const hasHeader = hasTitle || renders(description) || renders(actions)
      const hasLegacyChrome =
        hasHeader || renders(summary) || renders(footer) || props.minChartHeight !== undefined
      const bodyChildren = slotOrProp(slots.default, props.children)
      return h(
        Card,
        { className: props.className, 'data-mol-id': props.dataMolId },
        {
          default: () => [
            h('div', { class: cm.stack(4) }, [
              ...(hasHeader
                ? [
                    h(
                      'header',
                      { class: cm.flex({ justify: 'between', align: 'start', gap: 'sm' }) },
                      [
                        h('div', { class: cm.stack(1) }, [
                          ...(hasTitle
                            ? [
                                h(
                                  'h3',
                                  { class: cm.cn(cm.textSize('base'), cm.fontWeight('semibold')) },
                                  titleNodes,
                                ),
                              ]
                            : []),
                          ...(renders(description)
                            ? [h('p', { class: cm.textSize('sm') }, description)]
                            : []),
                        ]),
                        ...(renders(actions)
                          ? [h('div', { class: cm.flex({ align: 'center', gap: 'sm' }) }, actions)]
                          : []),
                      ],
                    ),
                  ]
                : []),
              ...(renders(summary)
                ? [
                    h(
                      'div',
                      { class: cm.flex({ align: 'center', gap: 'md', wrap: 'wrap' }) },
                      summary,
                    ),
                  ]
                : []),
              ...(hasLegacyChrome
                ? [
                    h(
                      'div',
                      { style: { minHeight: `${props.minChartHeight ?? 240}px` } },
                      bodyChildren,
                    ),
                  ]
                : bodyChildren),
              ...(renders(footer) ? [h('div', null, footer)] : []),
            ]),
          ],
        },
      )
    }
  },
})
