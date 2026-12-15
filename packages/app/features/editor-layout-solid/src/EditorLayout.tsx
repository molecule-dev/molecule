/**
 * Solid editor layout: sticky top bar → main canvas → optional side panel.
 *
 * Solid counterpart of `@molecule/app-editor-layout-react`'s `EditorLayout` —
 * the same props (React names), the same DOM for the same input.
 *
 * @module
 */

import { type Component, Show } from 'solid-js'

import { PresentWhileNode, ResolveNode } from '@molecule/app-solid'
import { getClassMap } from '@molecule/app-ui'

import type {
  EditorLayoutBodyProps,
  EditorLayoutCanvasProps,
  EditorLayoutProps,
  EditorLayoutSidePanelProps,
  EditorLayoutTopBarProps,
} from './types.js'

/**
 * Sticky top-bar region for composing an {@link EditorLayout}.
 *
 * @param props - Component props (see {@link EditorLayoutTopBarProps}).
 * @returns The rendered sticky top bar.
 */
export const EditorLayoutTopBar: Component<EditorLayoutTopBarProps> = (props) => {
  const cm = getClassMap()
  return (
    <div
      data-mol-id={props.dataMolId}
      class={props.className ? cm.cn(props.className) : undefined}
      style={{ position: 'sticky', top: '0px', 'z-index': 10 }}
    >
      {props.children}
    </div>
  )
}

/**
 * Flex row body container for composing an {@link EditorLayout}'s canvas and side panel.
 *
 * @param props - Component props (see {@link EditorLayoutBodyProps}).
 * @returns The rendered body container.
 */
export const EditorLayoutBody: Component<EditorLayoutBodyProps> = (props) => {
  const cm = getClassMap()
  return (
    <div
      data-mol-id={props.dataMolId}
      class={cm.cn(cm.flex({ align: 'stretch' }), cm.flex1, props.className)}
    >
      {props.children}
    </div>
  )
}

/**
 * Main editing canvas region (`<main>`) for composing an {@link EditorLayout}.
 *
 * @param props - Component props (see {@link EditorLayoutCanvasProps}).
 * @returns The rendered canvas container.
 */
export const EditorLayoutCanvas: Component<EditorLayoutCanvasProps> = (props) => {
  const cm = getClassMap()
  return (
    <main data-mol-id={props.dataMolId} class={cm.cn(cm.flex1, props.className)}>
      {props.children}
    </main>
  )
}

/**
 * Collapsible side-panel region (`<aside>`) for composing an {@link EditorLayout}.
 *
 * @param props - Component props (see {@link EditorLayoutSidePanelProps}).
 * @returns The rendered side panel container.
 */
export const EditorLayoutSidePanel: Component<EditorLayoutSidePanelProps> = (props) => {
  const cm = getClassMap()
  return (
    <aside data-mol-id={props.dataMolId} class={cm.cn(cm.shrink0, props.className)}>
      {props.children}
    </aside>
  )
}

/**
 * Three-region editor scaffold: sticky top bar + main canvas + optional
 * collapsible side panel.
 *
 * Used by blog post editors, product-listing editors, chatbot flow editors,
 * design canvases, etc.
 *
 * @param props - Component props (see {@link EditorLayoutProps}).
 * @returns The rendered editor layout.
 */
export const EditorLayout: Component<EditorLayoutProps> = (props) => {
  const cm = getClassMap()
  const position = (): 'left' | 'right' => props.sidePanelPosition ?? 'right'
  const panelOpen = (): boolean => props.sidePanelOpen ?? true
  return (
    <div
      data-mol-id={props.dataMolId}
      class={cm.cn(cm.flex({ direction: 'col' }), cm.h('screen'), props.className)}
    >
      <ResolveNode node={props.children}>
        {(content, hasChildren) => (
          <ResolveNode node={props.topBar}>
            {(topBar, hasTopBar) => (
              <ResolveNode node={props.canvas}>
                {(canvas, hasCanvas) => (
                  <>
                    <Show
                      when={!hasChildren() || hasTopBar() || hasCanvas() || 'sidePanel' in props}
                    >
                      <div style={{ position: 'sticky', top: '0px', 'z-index': 10 }}>
                        {topBar()}
                      </div>
                      <div class={cm.cn(cm.flex({ align: 'stretch' }), cm.flex1)}>
                        {panelOpen() && position() === 'left' && (
                          <PresentWhileNode node={props.sidePanel}>
                            {(sidePanel) => <aside class={cm.shrink0}>{sidePanel()}</aside>}
                          </PresentWhileNode>
                        )}
                        <main class={cm.flex1}>{canvas()}</main>
                        {panelOpen() && position() === 'right' && (
                          <PresentWhileNode node={props.sidePanel}>
                            {(sidePanel) => <aside class={cm.shrink0}>{sidePanel()}</aside>}
                          </PresentWhileNode>
                        )}
                      </div>
                    </Show>
                    {content()}
                  </>
                )}
              </ResolveNode>
            )}
          </ResolveNode>
        )}
      </ResolveNode>
    </div>
  )
}
