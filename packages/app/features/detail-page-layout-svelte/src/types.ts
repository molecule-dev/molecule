import type { Snippet } from 'svelte'

/** Props for {@link DetailPageLayout}. */
export interface DetailPageLayoutProps {
  /** Breadcrumb rendered above everything. */
  breadcrumb?: Snippet
  /** Sticky top bar — title, status, actions. */
  topBar?: Snippet
  /** Main content column (usually stacked cards / sections). Optional when composing `children`. */
  main?: Snippet
  /** Optional sidebar column (related items, metadata cards). */
  sidebar?: Snippet
  /** Sidebar position — `'right'` default or `'left'`. */
  sidebarPosition?: 'left' | 'right'
  /** Sidebar width preset. Defaults to `'md'`. */
  sidebarWidth?: 'sm' | 'md' | 'lg'
  /** Composed layout content. */
  children?: Snippet | string
  /** Extra classes on the outer wrapper. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props for {@link DetailPageLayoutBody}. */
export interface DetailPageLayoutBodyProps {
  /** Two-column body content. */
  children?: Snippet | string
  /** Extra classes on the body row. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props for {@link DetailPageLayoutMain}. */
export interface DetailPageLayoutMainProps {
  /** Main column content. */
  children?: Snippet | string
  /** Extra classes on the `<main>` element. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props for {@link DetailPageLayoutSidebar}. */
export interface DetailPageLayoutSidebarProps {
  /** Sidebar content. */
  children?: Snippet | string
  /** Sidebar width preset. Defaults to `'md'`. */
  width?: 'sm' | 'md' | 'lg'
  /** Extra classes on the `<aside>` element. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}
