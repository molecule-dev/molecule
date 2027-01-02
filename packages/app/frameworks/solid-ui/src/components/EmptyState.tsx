/**
 * EmptyState component — shown when a list or section has no data.
 *
 * @module
 */

import { type Component, Show, splitProps } from 'solid-js'

import { PresentWhileNode, rendersNode, resolveNode } from '@molecule/app-solid'
import { getClassMap } from '@molecule/app-ui'

import type { EmptyStateProps } from '../types.js'
import { reactDomProps, toStyleProps, type WithRef } from '../utilities/dom.js'

/**
 * Renders the EmptyState component.
 *
 * Displays a centered placeholder with an optional icon, title, description,
 * and a primary action when a list or section has no content.
 *
 * @param props - The component props.
 * @returns The rendered empty-state JSX.
 */
export const EmptyState: Component<WithRef<EmptyStateProps, HTMLDivElement>> = (props) => {
  const [local, rest] = splitProps(props, [
    'icon',
    'title',
    'description',
    'action',
    'children',
    'className',
    'style',
    'testId',
    'automationId',
    'disabled',
    'ref',
  ])

  const cm = getClassMap()
  const composed = resolveNode(() => local.children)
  const showTitle = (): boolean => local.title != null || !rendersNode(composed())
  const restMap = rest as Record<string, unknown>

  // React's `slot(...)`: an icon or action that renders nothing adds no element.
  return (
    <div
      ref={(el) => {
        if (typeof local.ref === 'function') local.ref(el)
      }}
      class={cm.cn(cm.emptyState, local.className)}
      style={toStyleProps(local.style)}
      {...reactDomProps(rest)}
      data-testid={(local.testId ?? restMap['data-testid']) as string | undefined}
      data-mol-id={(local.automationId ?? restMap['data-mol-id']) as string | undefined}
    >
      <PresentWhileNode node={local.icon}>
        {(icon) => <div class={cm.emptyStateIcon}>{icon()}</div>}
      </PresentWhileNode>
      <Show when={showTitle()}>
        <h2 class={cm.emptyStateTitle}>{local.title}</h2>
      </Show>
      <Show when={local.description}>
        <p class={cm.emptyStateDescription}>{local.description}</p>
      </Show>
      <PresentWhileNode node={local.action}>
        {(action) => <div class={cm.emptyStateAction}>{action()}</div>}
      </PresentWhileNode>
      {composed()}
    </div>
  )
}
