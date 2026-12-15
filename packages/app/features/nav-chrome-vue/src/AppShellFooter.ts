/**
 * Vue bottom page footer shell.
 *
 * Vue counterpart of `@molecule/app-nav-chrome-react`'s `AppShellFooter` —
 * the same props (React names), the same DOM for the same input.
 *
 * @module
 */

import { defineComponent, h, type PropType, type VNode } from 'vue'

import { getClassMap } from '@molecule/app-ui'
import { toChildArray, useTranslation } from '@molecule/app-vue'

import { nodeList, slotOrProp } from './internal.js'
import type { FooterLink } from './types.js'

/** The left-side brand / copyright container of an {@link AppShellFooter}. */
export const AppShellFooterBrand = defineComponent({
  name: 'AppShellFooterBrand',
  props: { children: null, className: String, dataMolId: String },
  setup(props, { slots }) {
    const cm = getClassMap()
    return () =>
      h(
        'div',
        {
          class: cm.cn(cm.flex({ align: 'center', gap: 'sm' }), props.className),
          'data-mol-id': props.dataMolId,
        },
        slots.default ? slots.default() : toChildArray(props.children),
      )
  },
})

/** The copyright notice inside an {@link AppShellFooterBrand}. */
export const AppShellFooterCopyright = defineComponent({
  name: 'AppShellFooterCopyright',
  props: { children: null, className: String, dataMolId: String },
  setup(props, { slots }) {
    const cm = getClassMap()
    return () =>
      h(
        'span',
        { class: cm.cn(cm.textSize('xs'), props.className), 'data-mol-id': props.dataMolId },
        slots.default ? slots.default() : toChildArray(props.children),
      )
  },
})

/** The footer links navigation region of an {@link AppShellFooter}. */
export const AppShellFooterLinks = defineComponent({
  name: 'AppShellFooterLinks',
  props: { children: null, className: String, dataMolId: String },
  setup(props, { slots }) {
    const { t } = useTranslation()
    const cm = getClassMap()
    return () =>
      h(
        'nav',
        {
          'aria-label': t('navChrome.aria.footer', undefined, { defaultValue: 'Footer' }),
          class: cm.cn(cm.flex({ align: 'center', gap: 'md', wrap: 'wrap' }), props.className),
          'data-mol-id': props.dataMolId,
        },
        slots.default ? slots.default() : toChildArray(props.children),
      )
  },
})

/** The right-side actions container of an {@link AppShellFooter}. */
export const AppShellFooterActions = defineComponent({
  name: 'AppShellFooterActions',
  props: { children: null, className: String, dataMolId: String },
  setup(props, { slots }) {
    const cm = getClassMap()
    return () =>
      h(
        'div',
        {
          class: cm.cn(cm.flex({ align: 'center', gap: 'sm' }), props.className),
          'data-mol-id': props.dataMolId,
        },
        slots.default ? slots.default() : toChildArray(props.children),
      )
  },
})

/**
 * Bottom page footer shell. All content is optional — apps mix and match
 * logo / copyright / links / right-slot as the design demands.
 *
 * @param props - Component props (see {@link AppShellFooterProps}).
 * @returns The footer component.
 */
export const AppShellFooter = defineComponent({
  name: 'AppShellFooter',
  props: {
    children: null,
    logo: null,
    copyright: null,
    links: Array as PropType<FooterLink[]>,
    right: null,
    className: String,
  },
  setup(props, { slots }) {
    const { t } = useTranslation()
    const cm = getClassMap()

    return (): VNode => {
      const defaultChildren = slots.default
        ? toChildArray(slots.default())
        : toChildArray(props.children)
      const logoNodes = toChildArray(slots.logo ? slots.logo() : props.logo)
      const copyrightNodes = toChildArray(slots.copyright ? slots.copyright() : props.copyright)
      const showLegacyBrand =
        defaultChildren.length === 0 || logoNodes.length > 0 || copyrightNodes.length > 0

      return h(
        'footer',
        {
          class: cm.cn(
            cm.flex({ align: 'center', justify: 'between', gap: 'md', wrap: 'wrap' }),
            cm.sp('px', 4),
            cm.sp('py', 4),
            props.className,
          ),
        },
        [
          showLegacyBrand
            ? h('div', { class: cm.flex({ align: 'center', gap: 'sm' }) }, [
                ...logoNodes,
                ...(copyrightNodes.length > 0
                  ? [h('span', { class: cm.textSize('xs') }, copyrightNodes)]
                  : []),
              ])
            : null,
          props.links && props.links.length > 0
            ? h(
                'nav',
                {
                  'aria-label': t('navChrome.aria.footer', undefined, { defaultValue: 'Footer' }),
                  class: cm.flex({ align: 'center', gap: 'md', wrap: 'wrap' }),
                },
                props.links.map((l: FooterLink, i: number) =>
                  h(
                    'a',
                    {
                      key: i,
                      href: l.to ?? '#',
                      class: cm.cn(cm.textSize('sm'), cm.link),
                    },
                    nodeList(l.label),
                  ),
                ),
              )
            : null,
          ...slotOrProp(slots.right, props.right),
          ...defaultChildren,
        ],
      )
    }
  },
})
