import type { JSX, ReactNode } from 'react'

import { slot } from '@molecule/app-react/render'
import { getClassMap } from '@molecule/app-ui'
import { Box } from '@molecule/app-ui-react/elements'

/** Props for {@link EditorLayout}. */
export interface EditorLayoutProps {
  /** Sticky top bar — typically title + save/publish buttons + status indicator. */
  topBar?: ReactNode
  /** Main editing canvas (wysiwyg, drawable area, form, code editor). */
  canvas?: ReactNode
  /** Optional right-side settings / metadata panel. */
  sidePanel?: ReactNode
  /** Side-panel position — defaults to `'right'`. */
  sidePanelPosition?: 'left' | 'right'
  /** Whether the side panel is currently visible. */
  sidePanelOpen?: boolean
  /** Composable children (e.g. `<EditorLayoutTopBar>`, `<EditorLayoutBody>`, or custom content). */
  children?: ReactNode
  /** Extra classes. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props for {@link EditorLayoutTopBar}. */
export interface EditorLayoutTopBarProps {
  /** Top bar content. */
  children?: ReactNode
  /** Extra classes. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props for {@link EditorLayoutBody}. */
export interface EditorLayoutBodyProps {
  /** Main body row content (typically `<EditorLayoutCanvas>` and optional `<EditorLayoutSidePanel>`). */
  children?: ReactNode
  /** Extra classes. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props for {@link EditorLayoutCanvas}. */
export interface EditorLayoutCanvasProps {
  /** Main editing canvas content. */
  children?: ReactNode
  /** Extra classes. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props for {@link EditorLayoutSidePanel}. */
export interface EditorLayoutSidePanelProps {
  /** Side panel content. */
  children?: ReactNode
  /** Extra classes. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/**
 * Sticky top-bar region for composing an {@link EditorLayout}.
 *
 * @param props - Component props (see {@link EditorLayoutTopBarProps}).
 */
export function EditorLayoutTopBar({
  children,
  className,
  dataMolId,
}: EditorLayoutTopBarProps): JSX.Element {
  const cm = getClassMap()
  return (
    <Box
      as="div"
      data-mol-id={dataMolId}
      className={className ? cm.cn(className) : undefined}
      webStyle={{ position: 'sticky', top: 0, zIndex: 10 }}
    >
      {children}
    </Box>
  )
}

/**
 * Flex row body container for composing an {@link EditorLayout}'s canvas and side panel.
 *
 * @param props - Component props (see {@link EditorLayoutBodyProps}).
 */
export function EditorLayoutBody({
  children,
  className,
  dataMolId,
}: EditorLayoutBodyProps): JSX.Element {
  const cm = getClassMap()
  return (
    <Box
      as="div"
      data-mol-id={dataMolId}
      className={cm.cn(cm.flex({ align: 'stretch' }), cm.flex1, className)}
    >
      {children}
    </Box>
  )
}

/**
 * Main editing canvas region (`<main>`) for composing an {@link EditorLayout}.
 *
 * @param props - Component props (see {@link EditorLayoutCanvasProps}).
 */
export function EditorLayoutCanvas({
  children,
  className,
  dataMolId,
}: EditorLayoutCanvasProps): JSX.Element {
  const cm = getClassMap()
  return (
    <Box as="main" data-mol-id={dataMolId} className={cm.cn(cm.flex1, className)}>
      {children}
    </Box>
  )
}

/**
 * Collapsible side-panel region (`<aside>`) for composing an {@link EditorLayout}.
 *
 * @param props - Component props (see {@link EditorLayoutSidePanelProps}).
 */
export function EditorLayoutSidePanel({
  children,
  className,
  dataMolId,
}: EditorLayoutSidePanelProps): JSX.Element {
  const cm = getClassMap()
  return (
    <Box as="aside" data-mol-id={dataMolId} className={cm.cn(cm.shrink0, className)}>
      {children}
    </Box>
  )
}

/**
 * Three-region editor scaffold: sticky top bar + main canvas + optional
 * collapsible side panel.
 *
 * Used by blog post editors, product-listing editors, chatbot flow
 * editors, design canvases, etc.
 * @param props - Component props (see {@link EditorLayoutProps}).
 */
export function EditorLayout({
  topBar: topBarProp,
  canvas: canvasProp,
  sidePanel: sidePanelProp,
  sidePanelPosition = 'right',
  sidePanelOpen = true,
  children,
  className,
  dataMolId,
}: EditorLayoutProps): JSX.Element {
  const topBar = slot(topBarProp)
  const canvas = slot(canvasProp)
  const sidePanel = slot(sidePanelProp)
  const content = slot(children)
  const cm = getClassMap()
  const hasLegacy = topBar !== undefined || canvas !== undefined || sidePanel !== undefined
  const showLegacy = hasLegacy || content === undefined
  const showPanel = sidePanel !== undefined && sidePanelOpen
  return (
    <Box
      as="div"
      data-mol-id={dataMolId}
      className={cm.cn(cm.flex({ direction: 'col' }), cm.h('screen'), className)}
    >
      {showLegacy && (
        <>
          <Box as="div" webStyle={{ position: 'sticky', top: 0, zIndex: 10 }}>
            {topBar}
          </Box>
          <Box as="div" className={cm.cn(cm.flex({ align: 'stretch' }), cm.flex1)}>
            {showPanel && sidePanelPosition === 'left' && (
              <Box as="aside" className={cm.shrink0}>
                {sidePanel}
              </Box>
            )}
            <Box as="main" className={cm.flex1}>
              {canvas}
            </Box>
            {showPanel && sidePanelPosition === 'right' && (
              <Box as="aside" className={cm.shrink0}>
                {sidePanel}
              </Box>
            )}
          </Box>
        </>
      )}
      {content}
    </Box>
  )
}
