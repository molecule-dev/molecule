/**
 * Vue generic "thumbnail + text + actions" list-item row.
 *
 * Vue counterpart of `@molecule/app-list-item-row-react`'s `ListItemRow` —
 * the same props (React names), the same DOM for the same input.
 *
 * @module
 */

import { defineComponent, h, type PropType, useId, type VNode, type VNodeChild } from 'vue'

import { getClassMap } from '@molecule/app-ui'
import { OptimisticToggleButton } from '@molecule/app-ui-vue'
import { toChildArray } from '@molecule/app-vue'

import type { ListItemRowClassNames, ListItemRowProps } from './types.js'

/**
 * Resolves a node-valued prop that may also arrive as a same-named slot, with
 * React's truthiness: the slot wins when passed (it only exists when the
 * caller filled it), and a `''` / `null` prop renders nothing.
 *
 * @param slot - The slot render function, when the caller passed the slot.
 * @param prop - The prop value, when the caller passed the prop.
 * @returns The children to render.
 */
const slotOrProp = (
  slot: (() => VNodeChild[]) | undefined,
  prop: VNodeChild | null | undefined,
): VNodeChild[] => {
  if (slot) return toChildArray(slot())
  return prop ? toChildArray(prop) : []
}

/** Leading media/icon region of a list-item row. */
export const ListItemRowLeading = defineComponent({
  name: 'ListItemRowLeading',
  props: { children: null, className: String, dataMolId: String },
  setup(props, { slots }) {
    const cm = getClassMap()
    return (): VNode =>
      h(
        'div',
        { class: cm.cn(cm.shrink0, props.className), 'data-mol-id': props.dataMolId },
        slots.default ? slots.default() : toChildArray(props.children),
      )
  },
})

/** Flexible text column region of a list-item row. */
export const ListItemRowBody = defineComponent({
  name: 'ListItemRowBody',
  props: { children: null, className: String, dataMolId: String },
  setup(props, { slots }) {
    const cm = getClassMap()
    return (): VNode =>
      h(
        'div',
        { class: cm.cn(cm.flex1, cm.stack(0), props.className), 'data-mol-id': props.dataMolId },
        slots.default ? slots.default() : toChildArray(props.children),
      )
  },
})

/** Primary title line of a list-item row. */
export const ListItemRowTitle = defineComponent({
  name: 'ListItemRowTitle',
  props: { children: null, className: String, dataMolId: String },
  setup(props, { slots }) {
    const cm = getClassMap()
    return (): VNode =>
      h(
        'div',
        {
          class: cm.cn(cm.textSize('sm'), cm.fontWeight('semibold'), props.className),
          'data-mol-id': props.dataMolId,
        },
        slots.default ? slots.default() : toChildArray(props.children),
      )
  },
})

/** Secondary subtitle line of a list-item row. */
export const ListItemRowSubtitle = defineComponent({
  name: 'ListItemRowSubtitle',
  props: { children: null, className: String, dataMolId: String },
  setup(props, { slots }) {
    const cm = getClassMap()
    return (): VNode =>
      h(
        'div',
        { class: cm.cn(cm.textSize('sm'), props.className), 'data-mol-id': props.dataMolId },
        slots.default ? slots.default() : toChildArray(props.children),
      )
  },
})

/** Tertiary metadata line of a list-item row. */
export const ListItemRowMetadata = defineComponent({
  name: 'ListItemRowMetadata',
  props: { children: null, className: String, dataMolId: String },
  setup(props, { slots }) {
    const cm = getClassMap()
    return (): VNode =>
      h(
        'div',
        { class: cm.cn(cm.textSize('xs'), props.className), 'data-mol-id': props.dataMolId },
        slots.default ? slots.default() : toChildArray(props.children),
      )
  },
})

/** Trailing actions region positioned above the row open target. */
export const ListItemRowActions = defineComponent({
  name: 'ListItemRowActions',
  props: { children: null, className: String, dataMolId: String },
  setup(props, { slots }) {
    const cm = getClassMap()
    return (): VNode =>
      h(
        'div',
        {
          class: cm.cn(cm.shrink0, cm.position('relative'), props.className),
          'data-mol-id': props.dataMolId,
        },
        slots.default ? slots.default() : toChildArray(props.children),
      )
  },
})

/**
 * Generic "thumbnail + text + actions" row — used everywhere: navigation
 * lists, mobile menus, inbox-style threads, search results, picker dialogs,
 * bookmark lists, etc.
 *
 * With `onClick` the whole row is clickable through a transparent native
 * button over it, named by the title (`aria-labelledby`); Enter / Space on
 * that button run the same handler a click anywhere on the row runs, and the
 * inner controls (the `actions` slot) sit above the button and keep their own
 * clicks.
 *
 * Different from `<RowWithActions>` in `@molecule/app-data-table-ui-react`
 * in NOT being a `<tr>` — use this for non-table lists.
 *
 * @param props - Component props (see {@link ListItemRowProps}).
 * @returns The list-item row component.
 */
export const ListItemRow = defineComponent({
  name: 'ListItemRow',
  props: {
    children: null,
    title: null,
    subtitle: null,
    metadata: null,
    leading: null,
    actions: null,
    toggle: {
      type: Object as PropType<ListItemRowProps['toggle']>,
      default: undefined,
    },
    onClick: {
      type: Function as PropType<() => void>,
      default: undefined,
    },
    href: {
      type: String,
      default: undefined,
    },
    selected: {
      type: Boolean,
      default: undefined,
    },
    disabled: {
      type: Boolean,
      default: undefined,
    },
    density: {
      type: String as PropType<'comfortable' | 'compact'>,
      default: undefined,
    },
    className: { type: String, default: undefined },
    classNames: {
      type: Object as PropType<ListItemRowClassNames>,
      default: undefined,
    },
  },
  setup(props, { slots }) {
    const cm = getClassMap()
    const nameId = useId()

    return (): VNode => {
      const defaultChildren = toChildArray(slots.default ? slots.default() : props.children)
      const hasChildren = defaultChildren.length > 0
      const leading = slotOrProp(slots.leading, props.leading as VNodeChild | null | undefined)
      const title = slotOrProp(slots.title, props.title as VNodeChild | null | undefined)
      const subtitle = slotOrProp(slots.subtitle, props.subtitle as VNodeChild | null | undefined)
      const metadata = slotOrProp(slots.metadata, props.metadata as VNodeChild | null | undefined)
      const actions = slotOrProp(slots.actions, props.actions as VNodeChild | null | undefined)
      const toggle = props.toggle
      const isLink = Boolean(props.href && !props.disabled)
      const hasOpenTarget = isLink || Boolean(props.onClick)
      const showTextColumn =
        !hasChildren || title.length > 0 || subtitle.length > 0 || metadata.length > 0
      const contentId =
        hasOpenTarget && hasChildren && title.length === 0 ? `${nameId}-content` : undefined
      const openLabelledBy = contentId ?? nameId

      // The row's open control, rendered first like React's: an empty,
      // transparent anchor (when `href` is set and enabled) or native button
      // stretched over the whole row, under the content and under the actions slot.
      const openControl: VNodeChild | undefined = isLink
        ? h('a', {
            href: props.href,
            'aria-labelledby': openLabelledBy,
            'data-mol-id': 'list-item-row-open',
            onClick: props.onClick ? () => props.onClick?.() : undefined,
            class: cm.cn(cm.position('absolute'), cm.inset0, cm.cursorPointer),
          })
        : props.onClick
          ? h('button', {
              type: 'button',
              'aria-labelledby': openLabelledBy,
              'data-mol-id': 'list-item-row-open',
              disabled: props.disabled,
              onClick: () => {
                if (!props.disabled) props.onClick?.()
              },
              class: cm.cn(
                cm.position('absolute'),
                cm.inset0,
                props.disabled ? undefined : cm.cursorPointer,
              ),
              style: { background: 'transparent', border: 'none', padding: 0 },
            })
          : undefined

      const children: VNodeChild[] = [
        ...(openControl ? [openControl] : []),
        ...(leading.length > 0
          ? [h('div', { class: cm.cn(cm.shrink0, props.classNames?.leading) }, leading)]
          : []),
        ...(showTextColumn
          ? [
              h('div', { class: cm.cn(cm.flex1, cm.stack(0)) }, [
                h(
                  'div',
                  {
                    id: hasOpenTarget ? nameId : undefined,
                    class: cm.cn(
                      cm.textSize('sm'),
                      cm.fontWeight('semibold'),
                      props.classNames?.title,
                    ),
                  },
                  title,
                ),
                ...(subtitle.length > 0
                  ? [
                      h(
                        'div',
                        { class: cm.cn(cm.textSize('sm'), props.classNames?.subtitle) },
                        subtitle,
                      ),
                    ]
                  : []),
                ...(metadata.length > 0
                  ? [
                      h(
                        'div',
                        { class: cm.cn(cm.textSize('xs'), props.classNames?.metadata) },
                        metadata,
                      ),
                    ]
                  : []),
              ]),
            ]
          : []),
        ...(toggle || actions.length > 0
          ? [
              h(
                'div',
                { class: cm.cn(cm.shrink0, cm.position('relative'), props.classNames?.actions) },
                [...(toggle ? [h(OptimisticToggleButton, { ...toggle })] : []), ...actions],
              ),
            ]
          : []),
        ...defaultChildren,
      ]

      return h(
        'div',
        {
          id: contentId,
          'aria-current': props.selected ? 'true' : undefined,
          'aria-disabled': props.disabled,
          class: cm.cn(
            cm.flex({ align: 'center', gap: 'sm' }),
            cm.sp('px', 3),
            props.density === 'compact' ? cm.sp('py', 2) : cm.sp('py', 3),
            hasOpenTarget ? cm.position('relative') : undefined,
            props.classNames?.root,
            props.className,
          ),
          style: props.disabled ? { opacity: 0.5 } : undefined,
        },
        children,
      )
    }
  },
})
