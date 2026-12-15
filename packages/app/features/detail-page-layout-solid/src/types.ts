import type { JSX } from 'solid-js'

/** Props for {@link DetailPageLayout}. */
export interface DetailPageLayoutProps {
  /** Breadcrumb rendered above everything. */
  breadcrumb?: JSX.Element
  /** Sticky top bar — title, status, actions. */
  topBar?: JSX.Element
  /** Main content column (usually stacked cards / sections). Optional when composing `children`. */
  main?: JSX.Element
  /** Optional sidebar column (related items, metadata cards). */
  sidebar?: JSX.Element
  /** Sidebar position — `'right'` default or `'left'`. */
  sidebarPosition?: 'left' | 'right'
  /** Sidebar width preset. Defaults to `'md'`. */
  sidebarWidth?: 'sm' | 'md' | 'lg'
  /** Composed layout content. */
  children?: JSX.Element
  /** Extra classes on the outer wrapper. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props for {@link DetailPageLayoutBody}. */
export interface DetailPageLayoutBodyProps {
  /** Two-column body content. */
  children?: JSX.Element
  /** Extra classes on the body row. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props for {@link DetailPageLayoutMain}. */
export interface DetailPageLayoutMainProps {
  /** Main column content. */
  children?: JSX.Element
  /** Extra classes on the `<main>` element. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props for {@link DetailPageLayoutSidebar}. */
export interface DetailPageLayoutSidebarProps {
  /** Sidebar content. */
  children?: JSX.Element
  /** Sidebar width preset. Defaults to `'md'`. */
  width?: 'sm' | 'md' | 'lg'
  /** Extra classes on the `<aside>` element. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}
