/**
 * Vue avatar + name + optional subtitle row.
 *
 * Vue counterpart of `@molecule/app-avatar-stack-react`'s `UserChip` — the
 * same props (React names), the same DOM for the same input.
 *
 * @module
 */

import { defineComponent, h, type PropType, type VNode, type VNodeChild } from 'vue'

import { getClassMap } from '@molecule/app-ui'
import { Avatar } from '@molecule/app-ui-vue'
import { toChildArray } from '@molecule/app-vue'

import type { UserChipProps } from './types.js'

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
  return toChildArray(nodes).length > 0 ? nodes : []
}

/**
 * Stacked text column (name + optional subtitle) inside a composed {@link UserChip}.
 *
 * @param props - Component props (see {@link UserChipBodyProps}).
 * @returns The body column component.
 */
export const UserChipBody = defineComponent({
  name: 'UserChipBody',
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
          class: cm.cn(cm.flex1, cm.stack(0), props.className),
          'data-mol-id': props.dataMolId,
        },
        slots.default
          ? slots.default()
          : props.children !== undefined && props.children !== null
            ? [props.children]
            : [],
      )
  },
})

/**
 * Styled display-name text element for composing a {@link UserChip}.
 *
 * @param props - Component props (see {@link UserChipNameProps}).
 * @returns The name component.
 */
export const UserChipName = defineComponent({
  name: 'UserChipName',
  props: {
    children: null,
    className: String,
    dataMolId: String,
  },
  setup(props, { slots }) {
    const cm = getClassMap()
    return (): VNode =>
      h(
        'span',
        {
          class: cm.cn(cm.textSize('sm'), cm.fontWeight('medium'), props.className),
          'data-mol-id': props.dataMolId,
        },
        slots.default
          ? slots.default()
          : props.children !== undefined && props.children !== null
            ? [props.children]
            : [],
      )
  },
})

/**
 * Styled secondary line (role / email / handle) for composing a {@link UserChip}.
 *
 * @param props - Component props (see {@link UserChipSubtitleProps}).
 * @returns The subtitle component.
 */
export const UserChipSubtitle = defineComponent({
  name: 'UserChipSubtitle',
  props: {
    children: null,
    className: String,
    dataMolId: String,
  },
  setup(props, { slots }) {
    const cm = getClassMap()
    return (): VNode =>
      h(
        'span',
        {
          class: cm.cn(cm.textSize('xs'), props.className),
          'data-mol-id': props.dataMolId,
        },
        slots.default
          ? slots.default()
          : props.children !== undefined && props.children !== null
            ? [props.children]
            : [],
      )
  },
})

/**
 * Avatar + name + optional subtitle row — useful in dropdowns, mention
 * pickers, assignment popovers, and row-level user references.
 *
 * @param props - Component props (see {@link UserChipProps}).
 * @returns The user chip component.
 */
export const UserChip = defineComponent({
  name: 'UserChip',
  props: {
    name: String,
    href: String,
    nameLinkProps: Object as PropType<UserChipProps['nameLinkProps']>,
    src: String,
    subtitle: null,
    trailing: null,
    size: {
      type: String as PropType<'xs' | 'sm' | 'md' | 'lg'>,
      default: 'sm',
    },
    className: String,
    children: null,
  },
  setup(props, { slots }) {
    const cm = getClassMap()

    return (): VNode => {
      const subtitleSlot = slots.subtitle
      const trailingSlot = slots.trailing
      const subtitleNodes = slotOrProp(subtitleSlot, props.subtitle)
      const defaultChildren: VNodeChild[] = slots.default
        ? slots.default()
        : props.children !== undefined && props.children !== null
          ? [props.children]
          : []
      const { className, class: linkClass, ...linkAttrs } = props.nameLinkProps ?? {}
      const presetNodes: VNodeChild[] =
        props.name !== undefined
          ? [
              props.href === undefined
                ? h(Avatar, {
                    src: props.src,
                    alt: props.name,
                    name: props.name,
                    size: props.size,
                  })
                : h('div', { 'aria-hidden': 'true' }, [
                    h(Avatar, {
                      src: props.src,
                      alt: props.name,
                      name: props.name,
                      size: props.size,
                    }),
                  ]),
              h('div', { class: cm.cn(cm.flex1, cm.stack(0)) }, [
                props.href === undefined
                  ? h('span', { class: cm.cn(cm.textSize('sm'), cm.fontWeight('medium')) }, [
                      props.name,
                    ])
                  : h(
                      'a',
                      {
                        'data-mol-id': 'user-chip-profile',
                        ...linkAttrs,
                        href: props.href,
                        class: [
                          cm.cn(cm.textSize('sm'), cm.fontWeight('medium'), className),
                          linkClass,
                        ],
                      },
                      [props.name],
                    ),
                subtitleNodes.length > 0
                  ? h('span', { class: cm.textSize('xs') }, subtitleNodes)
                  : null,
              ]),
            ]
          : []
      return h('div', { class: cm.cn(cm.flex({ align: 'center', gap: 'sm' }), props.className) }, [
        ...presetNodes,
        ...slotOrProp(trailingSlot, props.trailing),
        ...defaultChildren,
      ])
    }
  },
})
