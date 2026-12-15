/**
 * Solid two- or three-row detail-page scaffold.
 *
 * Solid counterpart of `@molecule/app-detail-page-layout-react`'s
 * `DetailPageLayout` — the same props (React names), the same DOM for the
 * same input.
 *
 * @module
 */

import { type Component, Show } from 'solid-js'

import { PresentWhileNode, ResolveNode } from '@molecule/app-solid'
import { getClassMap } from '@molecule/app-ui'

import type {
  DetailPageLayoutBodyProps,
  DetailPageLayoutMainProps,
  DetailPageLayoutProps,
  DetailPageLayoutSidebarProps,
} from './types.js'

const SIDEBAR_WIDTH = { sm: 64, md: 80, lg: 96 } as const

/**
 * Two-column body row for a composed {@link DetailPageLayout}.
 *
 * @param props - Component props (see {@link DetailPageLayoutBodyProps}).
 * @returns The rendered body row.
 */
export const DetailPageLayoutBody: Component<DetailPageLayoutBodyProps> = (props) => {
  const cm = getClassMap()
  return (
    <div
      data-mol-id={props.dataMolId}
      class={cm.cn(cm.flex({ align: 'start', gap: 'lg', direction: 'row' }), props.className)}
    >
      {props.children}
    </div>
  )
}

/**
 * Main content column for a composed {@link DetailPageLayout}.
 *
 * @param props - Component props (see {@link DetailPageLayoutMainProps}).
 * @returns The rendered main column.
 */
export const DetailPageLayoutMain: Component<DetailPageLayoutMainProps> = (props) => {
  const cm = getClassMap()
  return (
    <main data-mol-id={props.dataMolId} class={cm.cn(cm.flex1, props.className)}>
      <div class={cm.stack(4)}>{props.children}</div>
    </main>
  )
}

/**
 * Sidebar column for a composed {@link DetailPageLayout}.
 *
 * @param props - Component props (see {@link DetailPageLayoutSidebarProps}).
 * @returns The rendered sidebar column.
 */
export const DetailPageLayoutSidebar: Component<DetailPageLayoutSidebarProps> = (props) => {
  const cm = getClassMap()
  const sidebarStyle = (): Record<string, string | number> => ({
    'flex-basis': `${SIDEBAR_WIDTH[props.width ?? 'md'] * 4}px`,
    'flex-shrink': 0,
  })
  return (
    <aside
      data-mol-id={props.dataMolId}
      class={props.className ? cm.cn(props.className) : undefined}
      style={sidebarStyle()}
    >
      {props.children}
    </aside>
  )
}

/**
 * Two- or three-row detail-page scaffold.
 *
 * Layout: breadcrumb (optional), top bar (optional sticky), two-column
 * body with a main region and an optional sidebar on either side.
 * Apps fill the slots with their own cards/sections, or compose freely with
 * `children`.
 *
 * @param props - Component props (see {@link DetailPageLayoutProps}).
 * @returns The rendered detail page layout.
 */
export const DetailPageLayout: Component<DetailPageLayoutProps> = (props) => {
  const cm = getClassMap()
  const position = (): 'left' | 'right' => props.sidebarPosition ?? 'right'
  const sidebarStyle = (): Record<string, string | number> => ({
    'flex-basis': `${SIDEBAR_WIDTH[props.sidebarWidth ?? 'md'] * 4}px`,
    'flex-shrink': 0,
  })
  return (
    <div class={cm.cn(cm.stack(4), props.className)} data-mol-id={props.dataMolId}>
      {props.breadcrumb}
      {props.topBar}
      <ResolveNode node={props.main}>
        {(main, hasMain) => (
          <Show
            when={hasMain()}
            fallback={
              <PresentWhileNode node={props.sidebar}>
                {(sidebar) => (
                  <div
                    class={cm.cn(
                      cm.flex({
                        align: 'start',
                        gap: 'lg',
                        direction: position() === 'left' ? 'row' : 'row',
                      }),
                    )}
                  >
                    {position() === 'left' && <aside style={sidebarStyle()}>{sidebar()}</aside>}
                    <main class={cm.flex1}>
                      <div class={cm.stack(4)}>{main()}</div>
                    </main>
                    {position() === 'right' && <aside style={sidebarStyle()}>{sidebar()}</aside>}
                  </div>
                )}
              </PresentWhileNode>
            }
          >
            <div
              class={cm.cn(
                cm.flex({
                  align: 'start',
                  gap: 'lg',
                  direction: position() === 'left' ? 'row' : 'row',
                }),
              )}
            >
              {position() === 'left' && (
                <PresentWhileNode node={props.sidebar}>
                  {(sidebar) => <aside style={sidebarStyle()}>{sidebar()}</aside>}
                </PresentWhileNode>
              )}
              <main class={cm.flex1}>
                <div class={cm.stack(4)}>{main()}</div>
              </main>
              {position() === 'right' && (
                <PresentWhileNode node={props.sidebar}>
                  {(sidebar) => <aside style={sidebarStyle()}>{sidebar()}</aside>}
                </PresentWhileNode>
              )}
            </div>
          </Show>
        )}
      </ResolveNode>
      {props.children}
    </div>
  )
}
