/**
 * Vue single KPI / metric display card — the counterpart of
 * `@molecule/app-kpi-card-react`'s `KpiCard`: the same props (React names), the
 * same ClassMap tokens, and the same DOM for the same input.
 *
 * @module
 */

import { defineComponent, h, type PropType, type VNode, type VNodeChild } from 'vue'

import { getClassMap } from '@molecule/app-ui'
import { Card } from '@molecule/app-ui-vue'
import { toChildArray } from '@molecule/app-vue'

import {
  KpiCardFooter,
  KpiCardHeader,
  KpiCardHeading,
  KpiCardSubtitle,
  KpiCardTitle,
  KpiCardValue,
} from './KpiCardParts.js'
import type { KpiCardAccentSide } from './types.js'

/**
 * Resolves a node-valued prop that may also arrive as a same-named slot: the
 * slot wins, and an absent pair contributes nothing.
 *
 * @param slot - The slot render function, when the caller passed the slot.
 * @param prop - The prop value, when the caller passed the prop.
 * @returns The children to render.
 */
const slotOrProp = (slot: (() => VNodeChild[]) | undefined, prop: VNodeChild): VNodeChild[] =>
  // An empty list renders nothing, as React's slot() treats it; toChildArray
  // also unwraps the reactive proxy a node passed through state reads as.
  toChildArray(slot ? slot() : prop)

/**
 * Single KPI / metric display card.
 *
 * Layout: `[icon? title  action?] [value] [trend? / subtitle?]`.
 * Apps use this for dashboard metrics, report summaries, and admin
 * overviews. Node-valued props (`title`, `value`, `subtitle`, `icon`,
 * `trend`, `action`) arrive as a prop or as a same-named slot — both work.
 *
 * @param props - Component props (see `KpiCardProps`).
 * @returns The KPI card component.
 */
export const KpiCard = defineComponent({
  name: 'KpiCard',
  props: {
    title: null,
    value: null,
    subtitle: null,
    icon: null,
    trend: null,
    action: null,
    children: null,
    accentSide: {
      type: String as PropType<KpiCardAccentSide>,
      default: 'none',
    },
    accentColor: String,
    upperLabel: {
      type: Boolean,
      default: false,
    },
    emphasizeValue: {
      type: Boolean,
      default: false,
    },
    hoverLift: {
      type: Boolean,
      default: false,
    },
    className: String,
    dataMolId: String,
  },
  setup(props, { slots }) {
    const cm = getClassMap()

    return (): VNode => {
      const accent = props.accentColor ?? cm.kpiCardAccentColor
      const accentClass =
        props.accentSide === 'left'
          ? cm.cn(cm.kpiCardAccentLeft, accent)
          : props.accentSide === 'top'
            ? cm.cn(cm.kpiCardAccentTop, accent)
            : ''
      const liftClass = props.hoverLift ? cm.kpiCardHoverLift : ''
      return h(
        Card,
        {
          className: cm.cn(accentClass, liftClass, props.className),
          'data-mol-id': props.dataMolId,
        },
        {
          default: () => {
            const children = slotOrProp(slots.default, props.children)
            const title = slotOrProp(slots.title, props.title)
            const value = slotOrProp(slots.value, props.value)
            const icon = slotOrProp(slots.icon, props.icon)
            const action = slotOrProp(slots.action, props.action)
            const subtitle = slotOrProp(slots.subtitle, props.subtitle)
            const trend = slotOrProp(slots.trend, props.trend)
            const showLegacy =
              children.length === 0 ||
              [title, value, icon, action, subtitle, trend].some((nodes) => nodes.length > 0)
            if (!showLegacy) return children

            return [
              h('div', { class: cm.stack(3) }, [
                h(KpiCardHeader, null, {
                  default: () => [
                    h(KpiCardHeading, null, {
                      default: () => [
                        ...icon,
                        h(
                          KpiCardTitle,
                          { upperLabel: props.upperLabel },
                          {
                            default: () => title,
                          },
                        ),
                      ],
                    }),
                    ...action,
                  ],
                }),
                h(KpiCardValue, { emphasizeValue: props.emphasizeValue }, { default: () => value }),
                trend.length > 0 || subtitle.length > 0
                  ? h(KpiCardFooter, null, {
                      default: () => [
                        ...trend,
                        ...(subtitle.length > 0
                          ? [h(KpiCardSubtitle, null, { default: () => subtitle })]
                          : []),
                      ],
                    })
                  : null,
              ]),
              ...children,
            ]
          },
        },
      )
    }
  },
})
