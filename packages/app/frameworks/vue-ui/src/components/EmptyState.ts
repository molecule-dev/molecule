/**
 * Vue EmptyState UI component with UIClassMap-driven styling.
 *
 * @module
 */

import { defineComponent, h, type PropType, type VNodeChild } from 'vue'

import type { EmptyStateProps } from '@molecule/app-ui'
import { getClassMap } from '@molecule/app-ui'
import { toChildArray } from '@molecule/app-vue'

import {
  childProp,
  classOf,
  renderedDefaultChildren,
  restAttrs,
  styleOf,
} from '../utilities/attrs.js'
import { useElementRef } from '../utilities/elementRef.js'

/**
 * Vue EmptyState UI component with UIClassMap-driven styling.
 *
 * Faithful port of `@molecule/app-ui-react`'s EmptyState: a centered
 * placeholder with an optional icon, title, description and primary action,
 * shown when a list or section has no content. `automationId` renders as the
 * `data-mol-id` attribute.
 */
export const EmptyState = defineComponent({
  name: 'MEmptyState',
  inheritAttrs: false,
  props: {
    children: childProp,
    icon: childProp,
    title: childProp,
    description: childProp,
    action: childProp,
    className: String,
    style: [String, Object] as PropType<EmptyStateProps['style']>,
    testId: String,
    automationId: String,
    disabled: Boolean,
  },
  setup(props, { attrs, slots, expose }) {
    const cm = getClassMap()
    const element = useElementRef<HTMLDivElement>(expose)

    return () => {
      const composed = renderedDefaultChildren(slots.default, props.children)
      const hasComposed = composed !== undefined
      const iconNode = props.icon ?? slots.icon?.()
      const icon = toChildArray(iconNode).length > 0 ? iconNode : undefined
      const title = props.title ?? slots.title?.()
      const description = props.description ?? slots.description?.()
      const actionNode = props.action ?? slots.action?.()
      const action = toChildArray(actionNode).length > 0 ? actionNode : undefined

      const children: VNodeChild[] = []
      if (icon) children.push(h('div', { class: cm.emptyStateIcon }, [icon]))
      if (!hasComposed || title != null)
        children.push(h('h2', { class: cm.emptyStateTitle }, [title]))
      if (description) children.push(h('p', { class: cm.emptyStateDescription }, [description]))
      if (action) children.push(h('div', { class: cm.emptyStateAction }, [action]))

      const rest = restAttrs(attrs)
      const resolvedTestId = props.testId ?? rest['data-testid']
      const resolvedMolId = props.automationId ?? rest['data-mol-id']

      return h(
        'div',
        {
          ...rest,
          ref: element,
          class: cm.cn(cm.emptyState, ...classOf(props.className, attrs)),
          style: styleOf(props.style, attrs),
          'data-testid': resolvedTestId,
          'data-mol-id': resolvedMolId,
        },
        [...children, ...(composed ?? [])],
      )
    }
  },
})
