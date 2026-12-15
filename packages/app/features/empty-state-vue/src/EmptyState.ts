/**
 * Vue generic centred empty-state panel.
 *
 * Vue counterpart of `@molecule/app-empty-state-react`'s `EmptyState` — the
 * same props (React names), the same DOM for the same input.
 *
 * @module
 */

import { defineComponent, h, type PropType, type VNode, type VNodeChild } from 'vue'

import { getClassMap } from '@molecule/app-ui'
import { toChildArray } from '@molecule/app-vue'

import type { EmptyStateProps } from './types.js'

/** The selected-view content `EmptyState` renders when its `view` prop is given. */
type SelectedView = NonNullable<EmptyStateProps['view']>

/**
 * A node as a render list, dropping the values React's `&&` treats as absent.
 *
 * @param node - The node value.
 * @returns The children to render.
 */
const nodesOf = (node: VNodeChild | null | undefined): VNodeChild[] => toChildArray(node)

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
  const nodes = slot ? slot() : nodesOf(prop)
  // A slot or prop that renders nothing is absent (React's `slot()`).
  return toChildArray(nodes).length > 0 ? nodes : []
}

/**
 * Circular icon badge for composing an {@link EmptyState}.
 *
 * @param props - Component props (see {@link EmptyStateIconProps}).
 * @returns The icon-badge component.
 */
export const EmptyStateIcon = defineComponent({
  name: 'EmptyStateIcon',
  props: {
    size: String as PropType<'sm' | 'md' | 'lg'>,
    children: null,
    className: String,
    dataMolId: String,
  },
  setup(props, { slots }) {
    const cm = getClassMap()
    return (): VNode => {
      const size = props.size ?? 'lg'
      return h(
        'div',
        {
          'data-mol-id': props.dataMolId,
          class: cm.cn(
            size === 'sm' ? cm.w(8) : size === 'md' ? cm.w(12) : cm.w(20),
            size === 'sm' ? cm.h(8) : size === 'md' ? cm.h(12) : cm.h(20),
            cm.roundedFull,
            cm.flex({ align: 'center', justify: 'center' }),
            size === 'sm' ? cm.sp('mb', 2) : size === 'md' ? cm.sp('mb', 4) : cm.sp('mb', 6),
            props.className,
          ),
        },
        slotOrProp(slots.default, props.children),
      )
    }
  },
})

/**
 * Heading element for composing an {@link EmptyState}.
 *
 * @param props - Component props (see {@link EmptyStateTitleProps}).
 * @returns The heading component.
 */
export const EmptyStateTitle = defineComponent({
  name: 'EmptyStateTitle',
  props: {
    size: String as PropType<'sm' | 'md' | 'lg'>,
    headingLevel: Number as PropType<2 | 3 | 4 | 5 | 6>,
    children: null,
    className: String,
    dataMolId: String,
  },
  setup(props, { slots }) {
    const cm = getClassMap()
    return (): VNode => {
      const size = props.size ?? 'lg'
      const headingTag =
        props.headingLevel === 2
          ? 'h2'
          : props.headingLevel === 4
            ? 'h4'
            : props.headingLevel === 5
              ? 'h5'
              : props.headingLevel === 6
                ? 'h6'
                : 'h3'
      return h(
        headingTag,
        {
          'data-mol-id': props.dataMolId,
          class: cm.cn(
            size === 'sm'
              ? cm.textSize('sm')
              : size === 'md'
                ? cm.textSize('lg')
                : cm.textSize('2xl'),
            size === 'sm' || size === 'md' ? cm.fontWeight('semibold') : cm.fontWeight('bold'),
            size === 'sm' || size === 'md' ? cm.sp('mb', 1) : cm.sp('mb', 2),
            props.className,
          ),
        },
        slotOrProp(slots.default, props.children),
      )
    }
  },
})

/**
 * Supporting description paragraph for composing an {@link EmptyState}.
 *
 * @param props - Component props (see {@link EmptyStateDescriptionProps}).
 * @returns The description component.
 */
export const EmptyStateDescription = defineComponent({
  name: 'EmptyStateDescription',
  props: {
    children: null,
    className: String,
    dataMolId: String,
  },
  setup(props, { slots }) {
    const cm = getClassMap()
    return (): VNode =>
      h(
        'p',
        {
          'data-mol-id': props.dataMolId,
          class: cm.cn(cm.maxW('md'), props.className),
        },
        slotOrProp(slots.default, props.children),
      )
  },
})

/**
 * Actions wrapper for composing an {@link EmptyState}.
 *
 * @param props - Component props (see {@link EmptyStateActionsProps}).
 * @returns The actions wrapper component.
 */
export const EmptyStateActions = defineComponent({
  name: 'EmptyStateActions',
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
          class: cm.cn(cm.sp('mt', 4), props.className),
        },
        slotOrProp(slots.default, props.children),
      )
  },
})

/**
 * Generic centred empty-state panel for lists, feeds, boards, and tables.
 *
 * Renders a vertical stack of [icon, title, description, action]. Typography
 * and spacing come from the wired ClassMap; per-app accent chrome (dashed
 * borders, tinted backgrounds, gradient CTAs) is passed via `className` on the
 * outer element. Node-valued props (`icon`, `title`, `description`, `action`)
 * arrive as a prop or as the same-named slot — both work.
 *
 * @param props - Component props (see {@link EmptyStateProps}).
 * @returns The empty-state component.
 */
export const EmptyState = defineComponent({
  name: 'EmptyState',
  props: {
    icon: null,
    title: null,
    description: null,
    action: null,
    children: null,
    view: Object as PropType<SelectedView>,
    size: String as PropType<'sm' | 'md' | 'lg'>,
    headingLevel: Number as PropType<2 | 3 | 4 | 5 | 6>,
    dataMolId: String,
    className: String,
    iconWrapperClassName: String,
  },
  setup(props, { slots }) {
    const cm = getClassMap()

    return (): VNode => {
      const view = props.view
      const content: SelectedView = view ?? {
        title: props.title,
        description: props.description,
        action: props.action,
      }
      // The selected view owns its message: a general title/description/action
      // beside it is ignored, as React's `view ?? { … }` ignores it.
      const pick = (
        name: 'title' | 'description' | 'action',
        fallback: VNodeChild | null | undefined,
      ): VNodeChild[] => (view ? nodesOf(fallback) : slotOrProp(slots[name], fallback))
      const icon = slotOrProp(slots.icon, props.icon)
      const title = pick('title', content.title)
      const description = pick('description', content.description)
      const action = pick('action', content.action)
      const defaultChildren = slotOrProp(slots.default, props.children)
      const hasLegacy =
        Boolean(view) ||
        icon.length > 0 ||
        title.length > 0 ||
        description.length > 0 ||
        action.length > 0
      const showLegacy = hasLegacy || defaultChildren.length === 0
      const size = props.size ?? 'lg'
      const headingTag =
        props.headingLevel === 2
          ? 'h2'
          : props.headingLevel === 4
            ? 'h4'
            : props.headingLevel === 5
              ? 'h5'
              : props.headingLevel === 6
                ? 'h6'
                : 'h3'
      return h(
        'section',
        {
          'data-mol-id': props.dataMolId,
          class: cm.cn(
            cm.flex({ direction: 'col', align: 'center', justify: 'center' }),
            cm.textCenter,
            size === 'sm' ? cm.sp('p', 4) : size === 'md' ? cm.sp('p', 6) : cm.sp('p', 12),
            props.className,
          ),
        },
        [
          ...(showLegacy
            ? [
                ...(icon.length > 0
                  ? [
                      h(
                        'div',
                        {
                          class: cm.cn(
                            size === 'sm' ? cm.w(8) : size === 'md' ? cm.w(12) : cm.w(20),
                            size === 'sm' ? cm.h(8) : size === 'md' ? cm.h(12) : cm.h(20),
                            cm.roundedFull,
                            cm.flex({ align: 'center', justify: 'center' }),
                            size === 'sm'
                              ? cm.sp('mb', 2)
                              : size === 'md'
                                ? cm.sp('mb', 4)
                                : cm.sp('mb', 6),
                            props.iconWrapperClassName,
                          ),
                        },
                        icon,
                      ),
                    ]
                  : []),
                h(
                  headingTag,
                  {
                    class: cm.cn(
                      size === 'sm'
                        ? cm.textSize('sm')
                        : size === 'md'
                          ? cm.textSize('lg')
                          : cm.textSize('2xl'),
                      size === 'sm' || size === 'md'
                        ? cm.fontWeight('semibold')
                        : cm.fontWeight('bold'),
                      size === 'sm' || size === 'md' ? cm.sp('mb', 1) : cm.sp('mb', 2),
                    ),
                  },
                  title,
                ),
                ...(description.length > 0
                  ? [
                      h(
                        'p',
                        {
                          class: cm.cn(
                            cm.maxW('md'),
                            action.length > 0
                              ? size === 'sm'
                                ? cm.sp('mb', 3)
                                : size === 'md'
                                  ? cm.sp('mb', 4)
                                  : cm.sp('mb', 6)
                              : cm.sp('mb', 0),
                          ),
                        },
                        description,
                      ),
                    ]
                  : []),
                ...action,
              ]
            : []),
          ...defaultChildren,
        ],
      )
    }
  },
})
