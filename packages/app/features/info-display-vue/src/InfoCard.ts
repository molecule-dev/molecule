/**
 * Vue Card wrapping a DefinitionList — the counterpart of
 * `@molecule/app-info-display-react`'s `InfoCard`: the same props (React names),
 * the same ClassMap tokens, and the same DOM for the same input.
 *
 * @module
 */

import { defineComponent, h, type PropType, toRaw, type VNode, type VNodeChild } from 'vue'

import { getClassMap } from '@molecule/app-ui'
import { Card } from '@molecule/app-ui-vue'
import { toChildArray } from '@molecule/app-vue'

import { DefinitionList } from './DefinitionList.js'
import type { DefinitionField } from './types.js'

/**
 * Resolves a node-valued prop that may also arrive as a same-named slot: the
 * slot wins, and an absent pair contributes nothing.
 *
 * @param slot - The slot render function, when the caller passed the slot.
 * @param prop - The prop value, when the caller passed the prop.
 * @returns The children to render.
 */
const slotOrProp = (slot: (() => VNodeChild[]) | undefined, prop: VNodeChild): VNodeChild[] => {
  if (slot) return slot()
  if (prop == null || prop === false) return []
  // A node passed through reactive state reads as a proxy; Vue writes `el`
  // onto every VNode it mounts, which would re-trigger the reading render.
  const value = toRaw(prop)
  return Array.isArray(value) ? value : [value]
}

/**
 * Card wrapping a `<DefinitionList>` of metadata fields.
 *
 * Used all over CRM/helpdesk/finance detail pages (CompanyInfoCard,
 * DealInfoCard, TicketDetailsCard, TransactionDetailsCard) — same shape
 * everywhere, only the fields differ.
 *
 * @param props - Component props (see {@link InfoCardProps}).
 * @returns The info card component.
 */
export const InfoCard = defineComponent({
  name: 'InfoCard',
  props: {
    title: null,
    icon: null,
    actions: null,
    children: null,
    fields: {
      type: Array as PropType<DefinitionField[]>,
    },
    columns: {
      type: Number as PropType<1 | 2 | 3>,
      default: 1,
    },
    className: String,
    dataMolId: String,
  },
  setup(props, { slots }) {
    const cm = getClassMap()

    return (): VNode =>
      h(
        Card,
        { className: cm.cn(props.className), 'data-mol-id': props.dataMolId },
        {
          default: () => {
            const title = toChildArray(slotOrProp(slots.title, props.title))
            const icon = toChildArray(slotOrProp(slots.icon, props.icon))
            const actions = toChildArray(slotOrProp(slots.actions, props.actions))
            const content = slotOrProp(slots.default, props.children)
            const showList = props.fields != null || toChildArray(content).length === 0
            return [
              showList || title.length > 0 || icon.length > 0 || actions.length > 0
                ? h('div', { class: cm.stack(3) }, [
                    h(
                      'header',
                      { class: cm.flex({ justify: 'between', align: 'center', gap: 'sm' }) },
                      [
                        h('div', { class: cm.flex({ align: 'center', gap: 'sm' }) }, [
                          ...icon,
                          (showList || title.length > 0) &&
                            h(
                              'h3',
                              { class: cm.cn(cm.textSize('base'), cm.fontWeight('semibold')) },
                              title,
                            ),
                        ]),
                        ...actions,
                      ],
                    ),
                    showList && h(DefinitionList, { fields: props.fields, columns: props.columns }),
                  ])
                : null,
              ...content,
            ]
          },
        },
      )
  },
})

/** Heading and actions row for a composed InfoCard. */
export const InfoCardHeader = defineComponent({
  name: 'InfoCardHeader',
  props: { children: null, className: String, dataMolId: String },
  setup(props, { slots }) {
    const cm = getClassMap()
    return (): VNode =>
      h(
        'header',
        {
          class: cm.cn(
            cm.flex({ justify: 'between', align: 'center', gap: 'sm' }),
            props.className,
          ),
          'data-mol-id': props.dataMolId,
        },
        slotOrProp(slots.default, props.children),
      )
  },
})

/** Card heading for a composed InfoCard. */
export const InfoCardTitle = defineComponent({
  name: 'InfoCardTitle',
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
        slotOrProp(slots.default, props.children),
      )
  },
})

/** Action controls for a composed InfoCard. */
export const InfoCardActions = defineComponent({
  name: 'InfoCardActions',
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
        slotOrProp(slots.default, props.children),
      )
  },
})

/** Stacked card content for a composed InfoCard. */
export const InfoCardBody = defineComponent({
  name: 'InfoCardBody',
  props: { children: null, className: String, dataMolId: String },
  setup(props, { slots }) {
    const cm = getClassMap()
    return (): VNode =>
      h(
        'div',
        { class: cm.cn(cm.stack(3), props.className), 'data-mol-id': props.dataMolId },
        slotOrProp(slots.default, props.children),
      )
  },
})
