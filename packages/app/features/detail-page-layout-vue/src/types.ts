import type { VNodeChild } from 'vue'

/** Props for {@link DetailPageLayout}. */
export interface DetailPageLayoutProps {
  /** Breadcrumb rendered above everything. */
  breadcrumb?: VNodeChild
  /** Sticky top bar — title, status, actions. */
  topBar?: VNodeChild
  /** Main content column (usually stacked cards / sections). Optional when composing `children`. */
  main?: VNodeChild
  /** Optional sidebar column (related items, metadata cards). */
  sidebar?: VNodeChild
  /** Sidebar position — `'right'` default or `'left'`. */
  sidebarPosition?: 'left' | 'right'
  /** Sidebar width preset. Defaults to `'md'`. */
  sidebarWidth?: 'sm' | 'md' | 'lg'
  /** Composed layout content. */
  children?: VNodeChild
  /** Extra classes on the outer wrapper. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props for {@link DetailPageLayoutBody}. */
export interface DetailPageLayoutBodyProps {
  /** Two-column body content. */
  children?: VNodeChild
  /** Extra classes on the body row. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props for {@link DetailPageLayoutMain}. */
export interface DetailPageLayoutMainProps {
  /** Main column content. */
  children?: VNodeChild
  /** Extra classes on the `<main>` element. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props for {@link DetailPageLayoutSidebar}. */
export interface DetailPageLayoutSidebarProps {
  /** Sidebar content. */
  children?: VNodeChild
  /** Sidebar width preset. Defaults to `'md'`. */
  width?: 'sm' | 'md' | 'lg'
  /** Extra classes on the `<aside>` element. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}
