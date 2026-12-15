/**
 * Vue PageHeader UI component with UIClassMap-driven styling.
 *
 * @module
 */

import { defineComponent, Fragment, h, type PropType, type VNodeChild } from 'vue'

import type { PageHeaderProps } from '@molecule/app-ui'
import { getClassMap } from '@molecule/app-ui'
import { toChildArray, useTranslation } from '@molecule/app-vue'
import { Link } from '@molecule/app-vue/link'

import { childProp, classOf, renderedDefaultChildren, styleOf } from '../utilities/attrs.js'
import { useElementRef } from '../utilities/elementRef.js'

/**
 * Vue PageHeader UI component with UIClassMap-driven styling.
 *
 * Faithful port of `@molecule/app-ui-react`'s PageHeader: a page title with
 * an optional breadcrumb trail, description and action buttons. `actions` is
 * node-valued, so it arrives as a VNode prop or the same-named slot.
 */
export const PageHeader = defineComponent({
  name: 'MPageHeader',
  inheritAttrs: false,
  props: {
    children: childProp,
    title: String,
    description: String,
    actions: childProp,
    breadcrumbs: {
      type: Array as PropType<PageHeaderProps['breadcrumbs']>,
      default: undefined,
    },
    className: String,
    style: [String, Object] as PropType<PageHeaderProps['style']>,
    testId: String,
    automationId: String,
  },
  setup(props, { attrs, slots, expose }) {
    const { t } = useTranslation()
    const cm = getClassMap()
    const element = useElementRef<HTMLDivElement>(expose)

    return () => {
      const composed = renderedDefaultChildren(slots.default, props.children)
      const hasComposed = composed !== undefined
      const actionsNode = props.actions ?? slots.actions?.()
      const actions = toChildArray(actionsNode).length > 0 ? actionsNode : undefined
      const breadcrumbs = props.breadcrumbs

      const children: VNodeChild[] = []
      if (breadcrumbs && breadcrumbs.length > 0) {
        const crumbs: VNodeChild[] = breadcrumbs.map((crumb, index) =>
          // React renders one `<React.Fragment key={index}>` per crumb, so Vue
          // keys the same fragment: a keyed list keeps (and moves) whole
          // crumb+separator units instead of diffing the flat child array.
          h(Fragment, { key: index }, [
            index > 0
              ? h('span', { class: cm.pageHeaderBreadcrumbSeparator, 'aria-hidden': 'true' }, '/')
              : null,
            crumb.href
              ? h(Link, { to: crumb.href, class: cm.pageHeaderBreadcrumbItem }, () => crumb.label)
              : h('span', { class: cm.pageHeaderBreadcrumbItem }, crumb.label),
          ]),
        )
        children.push(
          h(
            'nav',
            {
              class: cm.pageHeaderBreadcrumbs,
              'aria-label': t('ui.pageHeader.breadcrumbs', undefined, {
                defaultValue: 'Breadcrumb',
              }),
            },
            crumbs,
          ),
        )
      }

      const heading: VNodeChild[] = []
      if (!hasComposed || props.title != null)
        heading.push(h('h1', { class: cm.pageHeaderTitle }, props.title))
      if (props.description)
        heading.push(h('p', { class: cm.pageHeaderDescription }, props.description))

      const row: VNodeChild[] = []
      if (heading.length) row.push(h('div', null, heading))
      if (actions) row.push(h('div', { class: cm.pageHeaderActions }, [actions]))
      if (row.length)
        children.push(h('div', { class: cm.flex({ justify: 'between', align: 'center' }) }, row))

      return h(
        'div',
        {
          ref: element,
          class: cm.cn(cm.pageHeader, ...classOf(props.className, attrs)),
          style: styleOf(props.style, attrs),
          'data-testid': props.testId,
          'data-mol-id': props.automationId,
        },
        [...children, ...(composed ?? [])],
      )
    }
  },
})
