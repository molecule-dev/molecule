import type { JSX, ReactNode } from 'react'

import { slot } from '@molecule/app-react/render'
import { getClassMap } from '@molecule/app-ui'
import { Box } from '@molecule/app-ui-react/elements'

/** Props for {@link DetailPageLayout}. */
export interface DetailPageLayoutProps {
  /** Breadcrumb rendered above everything. */
  breadcrumb?: ReactNode
  /** Sticky top bar — title, status, actions. */
  topBar?: ReactNode
  /** Main content column (usually stacked cards / sections). Optional when composing `children`. */
  main?: ReactNode
  /** Optional sidebar column (related items, metadata cards). */
  sidebar?: ReactNode
  /** Sidebar position — `'right'` default or `'left'`. */
  sidebarPosition?: 'left' | 'right'
  /** Sidebar width preset. Defaults to `'md'`. */
  sidebarWidth?: 'sm' | 'md' | 'lg'
  /** Composed layout content (e.g. {@link DetailPageLayoutBody}, {@link DetailPageLayoutMain}, {@link DetailPageLayoutSidebar}). */
  children?: ReactNode
  /** Extra classes on the outer wrapper. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props for {@link DetailPageLayoutBody}. */
export interface DetailPageLayoutBodyProps {
  /** Two-column body content (e.g. {@link DetailPageLayoutMain} and {@link DetailPageLayoutSidebar}). */
  children?: ReactNode
  /** Extra classes on the body row. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props for {@link DetailPageLayoutMain}. */
export interface DetailPageLayoutMainProps {
  /** Main column content (stacked cards / sections). */
  children?: ReactNode
  /** Extra classes on the `<main>` element. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props for {@link DetailPageLayoutSidebar}. */
export interface DetailPageLayoutSidebarProps {
  /** Sidebar content (related items, metadata cards). */
  children?: ReactNode
  /** Sidebar width preset. Defaults to `'md'`. */
  width?: 'sm' | 'md' | 'lg'
  /** Extra classes on the `<aside>` element. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

const SIDEBAR_WIDTH = { sm: 64, md: 80, lg: 96 } as const

/**
 * Two-column body row for a composed {@link DetailPageLayout}.
 * @param props - Component props (see {@link DetailPageLayoutBodyProps}).
 */
export function DetailPageLayoutBody({
  children,
  className,
  dataMolId,
}: DetailPageLayoutBodyProps): JSX.Element {
  const cm = getClassMap()
  return (
    <Box
      as="div"
      data-mol-id={dataMolId}
      className={cm.cn(cm.flex({ align: 'start', gap: 'lg', direction: 'row' }), className)}
    >
      {children}
    </Box>
  )
}

/**
 * Main content column for a composed {@link DetailPageLayout}.
 * @param props - Component props (see {@link DetailPageLayoutMainProps}).
 */
export function DetailPageLayoutMain({
  children,
  className,
  dataMolId,
}: DetailPageLayoutMainProps): JSX.Element {
  const cm = getClassMap()
  return (
    <Box as="main" data-mol-id={dataMolId} className={cm.cn(cm.flex1, className)}>
      <Box as="div" className={cm.stack(4)}>
        {children}
      </Box>
    </Box>
  )
}

/**
 * Sidebar column for a composed {@link DetailPageLayout}.
 * @param props - Component props (see {@link DetailPageLayoutSidebarProps}).
 */
export function DetailPageLayoutSidebar({
  children,
  width = 'md',
  className,
  dataMolId,
}: DetailPageLayoutSidebarProps): JSX.Element {
  const cm = getClassMap()
  const sidebarStyle = { flexBasis: `${SIDEBAR_WIDTH[width] * 4}px`, flexShrink: 0 }
  return (
    <Box
      as="aside"
      data-mol-id={dataMolId}
      className={className ? cm.cn(className) : undefined}
      webStyle={sidebarStyle}
    >
      {children}
    </Box>
  )
}

/**
 * Two- or three-row detail-page scaffold.
 *
 * Layout: breadcrumb (optional), top bar (optional sticky), two-column
 * body with a main region and an optional sidebar on either side.
 * Apps fill the slots with their own cards/sections, or compose freely with
 * `children` and {@link DetailPageLayoutBody} / {@link DetailPageLayoutMain} /
 * {@link DetailPageLayoutSidebar}.
 * @param props - Component props (see {@link DetailPageLayoutProps}).
 */
export function DetailPageLayout({
  breadcrumb,
  topBar,
  main: mainProp,
  sidebar: sidebarProp,
  sidebarPosition = 'right',
  sidebarWidth = 'md',
  children,
  className,
  dataMolId,
}: DetailPageLayoutProps): JSX.Element {
  const main = slot(mainProp)
  const sidebar = slot(sidebarProp)
  const cm = getClassMap()
  const sidebarStyle = { flexBasis: `${SIDEBAR_WIDTH[sidebarWidth] * 4}px`, flexShrink: 0 }
  const hasBody = main !== undefined || sidebar !== undefined
  return (
    <Box as="div" data-mol-id={dataMolId} className={cm.cn(cm.stack(4), className)}>
      {breadcrumb}
      {topBar}
      {hasBody && (
        <Box
          as="div"
          className={cm.cn(
            cm.flex({
              align: 'start',
              gap: 'lg',
              direction: sidebarPosition === 'left' ? 'row' : 'row',
            }),
          )}
        >
          {sidebar && sidebarPosition === 'left' && (
            <Box as="aside" webStyle={sidebarStyle}>
              {sidebar}
            </Box>
          )}
          <Box as="main" className={cm.flex1}>
            <Box as="div" className={cm.stack(4)}>
              {main}
            </Box>
          </Box>
          {sidebar && sidebarPosition === 'right' && (
            <Box as="aside" webStyle={sidebarStyle}>
              {sidebar}
            </Box>
          )}
        </Box>
      )}
      {children}
    </Box>
  )
}
