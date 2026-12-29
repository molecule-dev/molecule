/**
 * Vue app-shell header — logo + appName on the left, slotted actions on the
 * right.
 *
 * @module
 */

import { defineComponent, h, type PropType, type VNodeChild } from 'vue'

import { getClassMap } from '@molecule/app-ui'
import { Flex } from '@molecule/app-ui-vue'
import { Link, toChildArray } from '@molecule/app-vue'

import { DefaultThemeToggle } from './DefaultThemeToggle.js'
import type { AppHeaderNavigation } from './types.js'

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
 * A {@link Link} default slot that renders a navigation destination's
 * content: a node array stays as-is, any other value is the single child.
 *
 * @param children - The destination's declared content.
 * @returns The slot's render function.
 */
const linkSlot =
  (children: VNodeChild): (() => VNodeChild[]) =>
  () =>
    Array.isArray(children) ? children : [children]

/** Brand region for composing an {@link AppHeader}. */
export const AppHeaderBrand = defineComponent({
  name: 'AppHeaderBrand',
  props: {
    children: null,
    className: String,
    dataMolId: String,
  },
  setup(props, { slots }) {
    const cm = getClassMap()
    return (): VNodeChild =>
      h(
        'div',
        {
          class: cm.cn(cm.flex({ align: 'center', gap: 'xs' }), props.className),
          'data-mol-id': props.dataMolId,
        },
        toChildArray(nodeOrSlot(props.children, slots.default)),
      )
  },
})

/** Navigation landmark region for composing an {@link AppHeader}. */
export const AppHeaderNav = defineComponent({
  name: 'AppHeaderNav',
  props: {
    children: null,
    className: String,
    dataMolId: String,
  },
  setup(props, { slots }) {
    const cm = getClassMap()
    return (): VNodeChild =>
      h(
        'nav',
        {
          class: cm.cn(cm.flex({ align: 'center', gap: 'sm' }), props.className),
          'data-mol-id': props.dataMolId,
        },
        toChildArray(nodeOrSlot(props.children, slots.default)),
      )
  },
})

/** Right-side actions cluster for composing an {@link AppHeader}. */
export const AppHeaderActions = defineComponent({
  name: 'AppHeaderActions',
  props: {
    children: null,
    className: String,
    dataMolId: String,
  },
  setup(props, { slots }) {
    const cm = getClassMap()
    return (): VNodeChild =>
      h(
        'div',
        {
          class: cm.cn(cm.flex({ align: 'center', gap: 'sm' }), props.className),
          'data-mol-id': props.dataMolId,
        },
        toChildArray(nodeOrSlot(props.children, slots.default)),
      )
  },
})

/**
 * Sticky top app-shell header — logo + appName on the left, slotted actions
 * on the right. All visual styling routes through ClassMap tokens
 * (`cm.headerBar`, `cm.headerFixed`, `cm.logoText`) so the bonded styling
 * layer controls the visual treatment.
 *
 * Vue counterpart of `@molecule/app-header-react`'s `AppHeader` — the same
 * props (React names), the same DOM for the same input.
 *
 * @param props - Component props (see {@link AppHeaderProps}).
 * @returns The header component.
 */
export const AppHeader = defineComponent({
  name: 'AppHeader',
  props: {
    appName: String,
    logoSrc: {
      type: String,
      default: '/logo.svg',
    },
    logoSize: {
      type: Number,
      default: 30,
    },
    brandTo: {
      type: String,
      default: '/',
    },
    brandClassName: String,
    navigation: Object as PropType<AppHeaderNavigation>,
    // Node-valued props: declared with `null` (any runtime type, no
    // validation — a VNode, a string, or `null` to hide).
    userMenu: null,
    themeToggle: null,
    extraActions: null,
    children: null,
    fixed: {
      type: Boolean,
      default: true,
    },
    className: String,
    innerClassName: String,
    dataMolId: String,
  },
  setup(props, { slots }) {
    const cm = getClassMap()

    /**
     * The theme toggle to render: an explicitly passed prop (where `null`
     * force-hides it), otherwise the same-named slot, otherwise the resilient
     * default probe.
     *
     * @returns The toggle's children.
     */
    const themeToggle = (): VNodeChild[] => {
      // An explicit `null` prop force-hides the toggle.
      if (props.themeToggle === null) return []
      // React's `slot(themeToggleProp) ?? DEFAULT_THEME_TOGGLE`: an empty list
      // (a `v-for` over no rows) renders nothing, so the default shows instead.
      const supplied = toChildArray(
        props.themeToggle !== undefined ? props.themeToggle : slots.themeToggle?.(),
      )
      return supplied.length > 0 ? supplied : [h(DefaultThemeToggle)]
    }

    return (): VNodeChild => {
      const navigation = props.navigation
      const defaultChildren = toChildArray(nodeOrSlot(props.children, slots.default))
      const extraActions = nodeOrSlot(props.extraActions, slots.extraActions)
      const userMenu = nodeOrSlot(props.userMenu, slots.userMenu)
      const hasLegacy =
        props.appName !== undefined ||
        navigation !== undefined ||
        props.themeToggle !== undefined ||
        slots.themeToggle !== undefined ||
        toChildArray(extraActions).length > 0 ||
        toChildArray(userMenu).length > 0
      const showLegacy = hasLegacy || defaultChildren.length === 0
      // With declared destinations the inner element is a named navigation
      // landmark wrapping the brand and the actions (React's `Inner`).
      const Inner = navigation ? 'nav' : 'div'
      return h(
        'header',
        {
          class: cm.cn(cm.headerBar, props.fixed ? cm.headerFixed : '', props.className),
          'data-mol-id': props.dataMolId,
        },
        [
          h(
            Inner,
            {
              class: cm.cn(cm.headerInner, navigation?.className, props.innerClassName),
              'aria-label': navigation?.label,
            },
            [
              h(
                Flex,
                { align: 'center', justify: 'between', className: cm.h('full') },
                {
                  default: () => [
                    ...(showLegacy
                      ? [
                          h(
                            Link,
                            { to: props.brandTo, class: props.brandClassName },
                            {
                              default: () => [
                                h(
                                  Flex,
                                  { align: 'center', gap: 'xs' },
                                  {
                                    default: () => [
                                      h('img', {
                                        src: props.logoSrc,
                                        width: props.logoSize,
                                        height: props.logoSize,
                                        alt: '',
                                      }),
                                      h('span', { class: cm.logoText }, props.appName),
                                    ],
                                  },
                                ),
                              ],
                            },
                          ),
                        ]
                      : []),
                    ...defaultChildren,
                    ...(showLegacy
                      ? [
                          h(
                            Flex,
                            { align: 'center', gap: 'sm' },
                            {
                              default: () => [
                                ...(navigation
                                  ? [
                                      h(
                                        'ul',
                                        {
                                          class: cm.cn(
                                            cm.flex({
                                              direction: 'row',
                                              align: 'center',
                                              gap: 'md',
                                            }),
                                            navigation.listClassName,
                                          ),
                                        },
                                        Object.entries(navigation.links).flatMap(([to, link]) => {
                                          if (!link) return []
                                          const { children, ...attributes } = link
                                          return [
                                            h('li', { class: navigation?.itemClassName }, [
                                              h(Link, { to, ...attributes }, linkSlot(children)),
                                            ]),
                                          ]
                                        }),
                                      ),
                                    ]
                                  : []),
                                ...themeToggle(),
                                ...extraActions,
                                ...userMenu,
                              ],
                            },
                          ),
                        ]
                      : []),
                  ],
                },
              ),
            ],
          ),
        ],
      )
    }
  },
})
