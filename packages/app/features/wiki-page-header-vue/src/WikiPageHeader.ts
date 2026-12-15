/**
 * Vue wiki / docs page header — breadcrumb + title + meta row + Edit/History
 * actions.
 *
 * @module
 */

import { defineComponent, h, type PropType, type VNode, type VNodeChild } from 'vue'

import { getClassMap } from '@molecule/app-ui'
import { Button } from '@molecule/app-ui-vue'
import { toChildArray, useTranslation } from '@molecule/app-vue'

/**
 * Resolves a node-valued prop that may also arrive as a same-named slot: the
 * prop when given, otherwise the slot, otherwise nothing. `null` contributes
 * nothing (React renders `{null}` the same way).
 *
 * @param value - The prop's value, when the caller passed the prop.
 * @param slot - The same-named slot's render function, when provided.
 * @returns The children to render.
 */
const nodeOrSlot = (
  value: VNodeChild | null | undefined,
  slot: (() => VNodeChild[]) | undefined,
): VNodeChild[] => {
  if (value !== undefined && value !== null && value !== false) return [value]
  if (slot) return slot()
  return []
}

/**
 * Whether a node-valued prop, or its same-named slot, renders anything.
 *
 * @param value - The prop's value, when the caller passed the prop.
 * @param slot - The same-named slot's render function, when provided.
 * @returns True when non-empty content would render.
 */
const hasNodeOrSlot = (
  value: VNodeChild | null | undefined,
  slot: (() => VNodeChild[]) | undefined,
): boolean => toChildArray(nodeOrSlot(value, slot)).length > 0

/**
 * Resolves default slot or `children` prop: the slot wins, and an empty pair
 * contributes nothing.
 *
 * @param slot - Default slot render function, when provided.
 * @param prop - The `children` prop value, when passed.
 * @returns The children to render.
 */
const slotOrProp = (
  slot: (() => VNodeChild[]) | undefined,
  prop: VNodeChild | null | undefined,
): VNodeChild[] => {
  const nodes: VNodeChild[] = slot
    ? slot()
    : prop !== undefined && prop !== null && prop !== false
      ? [prop]
      : []
  return toChildArray(nodes).length > 0 ? nodes : []
}

/**
 * Top flex row pairing title and actions for a composed {@link WikiPageHeader}.
 *
 * @param props - Component props (see `WikiPageHeaderMainProps`).
 * @returns The main row component.
 */
export const WikiPageHeaderMain = defineComponent({
  name: 'WikiPageHeaderMain',
  props: {
    children: null,
    className: { type: String, default: undefined },
    dataMolId: { type: String, default: undefined },
  },
  setup(props, { slots }) {
    const cm = getClassMap()
    return (): VNode =>
      h(
        'div',
        {
          'data-mol-id': props.dataMolId,
          class: cm.cn(
            cm.flex({ justify: 'between', align: 'start', gap: 'md', wrap: 'wrap' }),
            props.className,
          ),
        },
        slotOrProp(slots.default, props.children),
      )
  },
})

/**
 * Primary heading for a composed {@link WikiPageHeader}.
 *
 * @param props - Component props (see `WikiPageHeaderTitleProps`).
 * @returns The title component.
 */
export const WikiPageHeaderTitle = defineComponent({
  name: 'WikiPageHeaderTitle',
  props: {
    children: null,
    className: { type: String, default: undefined },
    dataMolId: { type: String, default: undefined },
  },
  setup(props, { slots }) {
    const cm = getClassMap()
    return (): VNode =>
      h(
        'h1',
        {
          'data-mol-id': props.dataMolId,
          class: cm.cn(cm.textSize('3xl'), cm.fontWeight('bold'), props.className),
        },
        slotOrProp(slots.default, props.children),
      )
  },
})

/**
 * Right-aligned action controls group for a composed {@link WikiPageHeader}.
 *
 * @param props - Component props (see `WikiPageHeaderActionsProps`).
 * @returns The actions group component.
 */
export const WikiPageHeaderActions = defineComponent({
  name: 'WikiPageHeaderActions',
  props: {
    children: null,
    className: { type: String, default: undefined },
    dataMolId: { type: String, default: undefined },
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
 * Metadata row (version, updated info, tags) for a composed {@link WikiPageHeader}.
 *
 * @param props - Component props (see `WikiPageHeaderMetaProps`).
 * @returns The meta row component.
 */
export const WikiPageHeaderMeta = defineComponent({
  name: 'WikiPageHeaderMeta',
  props: {
    children: null,
    className: { type: String, default: undefined },
    dataMolId: { type: String, default: undefined },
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
 * Tag chips container for a composed {@link WikiPageHeader}.
 *
 * @param props - Component props (see `WikiPageHeaderTagsProps`).
 * @returns The tags component.
 */
export const WikiPageHeaderTags = defineComponent({
  name: 'WikiPageHeaderTags',
  props: {
    children: null,
    className: { type: String, default: undefined },
    dataMolId: { type: String, default: undefined },
  },
  setup(props, { slots }) {
    const cm = getClassMap()
    return (): VNode =>
      h(
        'span',
        {
          'data-mol-id': props.dataMolId,
          class: cm.cn(cm.flex({ align: 'center', gap: 'xs' }), props.className),
        },
        slotOrProp(slots.default, props.children),
      )
  },
})

/**
 * Wiki / docs / knowledge-base page header — breadcrumb + title + meta row
 * (version, updated time/by, tags) + Edit/History action buttons.
 *
 * Vue counterpart of `@molecule/app-wiki-page-header-react`'s
 * `WikiPageHeader` — the same props (React names), the same DOM for the same
 * input. The Edit / History buttons render only when `onEdit` / `onHistory`
 * are provided; their labels and the 'Updated' meta prefix go through
 * `useTranslation()` with React's exact keys and English defaults.
 *
 * @param props - Component props (see {@link WikiPageHeaderProps} in
 *   `./types.js`).
 * @returns The header component.
 */
export const WikiPageHeader = defineComponent({
  name: 'WikiPageHeader',
  props: {
    // Node-valued props: declared with `null` (any runtime type, no
    // validation — a VNode, a string, or `null` to hide).
    title: null,
    breadcrumb: null,
    version: null,
    updatedAt: null,
    updatedBy: null,
    tags: null,
    extraActions: null,
    onEdit: Function as PropType<() => void>,
    onHistory: Function as PropType<() => void>,
    children: null,
    className: String,
  },
  setup(props, { slots }) {
    const cm = getClassMap()
    const { t } = useTranslation()

    return (): VNode => {
      const hasLegacy =
        hasNodeOrSlot(props.title, slots.title) ||
        hasNodeOrSlot(props.breadcrumb, slots.breadcrumb) ||
        hasNodeOrSlot(props.version, slots.version) ||
        hasNodeOrSlot(props.updatedAt, slots.updatedAt) ||
        hasNodeOrSlot(props.updatedBy, slots.updatedBy) ||
        hasNodeOrSlot(props.tags, slots.tags) ||
        props.onEdit !== undefined ||
        props.onHistory !== undefined ||
        hasNodeOrSlot(props.extraActions, slots.extraActions)
      const tags = nodeOrSlot(props.tags, slots.tags)
      return h('header', { class: cm.cn(cm.stack(2), props.className) }, [
        ...(hasLegacy
          ? [
              ...nodeOrSlot(props.breadcrumb, slots.breadcrumb),
              h(
                'div',
                { class: cm.flex({ justify: 'between', align: 'start', gap: 'md', wrap: 'wrap' }) },
                [
                  h(
                    'h1',
                    { class: cm.cn(cm.textSize('3xl'), cm.fontWeight('bold')) },
                    nodeOrSlot(props.title, slots.title),
                  ),
                  h('div', { class: cm.flex({ align: 'center', gap: 'sm' }) }, [
                    props.onEdit
                      ? h(Button, { variant: 'ghost', size: 'sm', onClick: props.onEdit }, () =>
                          t('wiki.edit', {}, { defaultValue: 'Edit' }),
                        )
                      : null,
                    props.onHistory
                      ? h(Button, { variant: 'ghost', size: 'sm', onClick: props.onHistory }, () =>
                          t('wiki.history', {}, { defaultValue: 'History' }),
                        )
                      : null,
                    ...nodeOrSlot(props.extraActions, slots.extraActions),
                  ]),
                ],
              ),
              h('div', { class: cm.flex({ align: 'center', gap: 'sm', wrap: 'wrap' }) }, [
                hasNodeOrSlot(props.version, slots.version)
                  ? h(
                      'span',
                      { class: cm.cn(cm.textSize('xs'), cm.fontWeight('semibold')) },
                      nodeOrSlot(props.version, slots.version),
                    )
                  : null,
                hasNodeOrSlot(props.updatedAt, slots.updatedAt)
                  ? h('span', { class: cm.textSize('xs') }, [
                      t('wiki.updatedAt', {}, { defaultValue: 'Updated' }),
                      ' ',
                      ...nodeOrSlot(props.updatedAt, slots.updatedAt),
                    ])
                  : null,
                hasNodeOrSlot(props.updatedBy, slots.updatedBy)
                  ? h('span', { class: cm.textSize('xs') }, [
                      '· ',
                      ...nodeOrSlot(props.updatedBy, slots.updatedBy),
                    ])
                  : null,
                toChildArray(tags).length > 0
                  ? h('span', { class: cm.flex({ align: 'center', gap: 'xs' }) }, tags)
                  : null,
              ]),
            ]
          : []),
        ...slotOrProp(slots.default, props.children),
      ])
    }
  },
})
