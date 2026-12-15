/**
 * Vue detail-page header: leading slot + title/subtitle + status + right-aligned
 * actions, with an optional meta row and an optional search slot.
 *
 * Vue counterpart of `@molecule/app-detail-header-react`'s `DetailHeader` —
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

/**
 * Whether a node-valued prop has content to render: React's truthiness of the
 * node (`{subtitle && <p>}` renders no paragraph for an absent or empty value).
 *
 * @param slot - The slot render function, when the caller passed the slot.
 * @param prop - The prop value, when the caller passed the prop.
 * @returns Whether the pair carries content.
 */
const present = (
  slot: (() => VNodeChild[]) | undefined,
  prop: VNodeChild | null | undefined,
): boolean => toChildArray(slot ? slot() : prop).length > 0

/**
 * Top flex row for a composed {@link DetailHeader}.
 *
 * @param props - Component props (see `DetailHeaderMainProps`).
 * @returns The main row component.
 */
export const DetailHeaderMain = defineComponent({
  name: 'DetailHeaderMain',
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
            cm.flex({ justify: 'between', align: 'center', gap: 'md', wrap: 'wrap' }),
            props.className,
          ),
        },
        slotOrProp(slots.default, props.children),
      )
  },
})

/**
 * Primary heading for a composed {@link DetailHeader}.
 *
 * @param props - Component props (see `DetailHeaderTitleProps`).
 * @returns The title component.
 */
export const DetailHeaderTitle = defineComponent({
  name: 'DetailHeaderTitle',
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
          class: cm.cn(cm.textSize('2xl'), cm.fontWeight('bold'), props.className),
        },
        slotOrProp(slots.default, props.children),
      )
  },
})

/**
 * Subtitle paragraph for a composed {@link DetailHeader}.
 *
 * @param props - Component props (see `DetailHeaderSubtitleProps`).
 * @returns The subtitle component.
 */
export const DetailHeaderSubtitle = defineComponent({
  name: 'DetailHeaderSubtitle',
  props: {
    children: null,
    className: { type: String, default: undefined },
    dataMolId: { type: String, default: undefined },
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
 * Action controls group for a composed {@link DetailHeader}.
 *
 * @param props - Component props (see `DetailHeaderActionsProps`).
 * @returns The actions group component.
 */
export const DetailHeaderActions = defineComponent({
  name: 'DetailHeaderActions',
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
 * Metadata / chips row for a composed {@link DetailHeader}.
 *
 * @param props - Component props (see `DetailHeaderMetaProps`).
 * @returns The meta row component.
 */
export const DetailHeaderMeta = defineComponent({
  name: 'DetailHeaderMeta',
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
 * Header row for a detail page — leading slot + title/subtitle + status +
 * actions, with optional meta row and search slot.
 *
 * Different from `<PageHeader>` (used at the top of list/index pages)
 * in prioritising status + search + stickiness.
 *
 * @param props - Component props (see {@link DetailHeaderProps}).
 * @returns The detail header component.
 */
export const DetailHeader = defineComponent({
  name: 'DetailHeader',
  props: {
    title: null,
    subtitle: null,
    leading: null,
    status: null,
    actions: null,
    meta: null,
    search: null,
    sticky: { type: Boolean as PropType<boolean>, default: undefined },
    children: null,
    className: { type: String, default: undefined },
    dataMolId: { type: String, default: undefined },
  },
  setup(props, { slots }) {
    const cm = getClassMap()

    return (): VNode => {
      const hasMainRow =
        slots.title !== undefined ||
        props.title !== undefined ||
        slots.subtitle !== undefined ||
        props.subtitle !== undefined ||
        slots.leading !== undefined ||
        props.leading !== undefined ||
        slots.status !== undefined ||
        props.status !== undefined ||
        slots.search !== undefined ||
        props.search !== undefined ||
        slots.actions !== undefined ||
        props.actions !== undefined
      return h(
        'header',
        {
          'data-mol-id': props.dataMolId,
          class: cm.cn(cm.stack(2), props.className),
          style: props.sticky ? { position: 'sticky', top: 0, zIndex: 10 } : undefined,
        },
        [
          ...(hasMainRow
            ? [
                h(
                  'div',
                  {
                    class: cm.flex({
                      justify: 'between',
                      align: 'center',
                      gap: 'md',
                      wrap: 'wrap',
                    }),
                  },
                  [
                    h('div', { class: cm.flex({ align: 'center', gap: 'sm' }) }, [
                      ...slotOrProp(slots.leading, props.leading),
                      h('div', { class: cm.stack(1) }, [
                        h('div', { class: cm.flex({ align: 'center', gap: 'sm' }) }, [
                          h(
                            'h1',
                            { class: cm.cn(cm.textSize('2xl'), cm.fontWeight('bold')) },
                            slotOrProp(slots.title, props.title),
                          ),
                          ...slotOrProp(slots.status, props.status),
                        ]),
                        ...(present(slots.subtitle, props.subtitle)
                          ? [
                              h(
                                'p',
                                { class: cm.textSize('sm') },
                                slotOrProp(slots.subtitle, props.subtitle),
                              ),
                            ]
                          : []),
                      ]),
                    ]),
                    h('div', { class: cm.flex({ align: 'center', gap: 'sm' }) }, [
                      ...slotOrProp(slots.search, props.search),
                      ...slotOrProp(slots.actions, props.actions),
                    ]),
                  ],
                ),
              ]
            : []),
          ...(present(slots.meta, props.meta)
            ? [
                h(
                  'div',
                  { class: cm.flex({ align: 'center', gap: 'sm', wrap: 'wrap' }) },
                  slotOrProp(slots.meta, props.meta),
                ),
              ]
            : []),
          ...slotOrProp(slots.default, props.children),
        ],
      )
    }
  },
})
