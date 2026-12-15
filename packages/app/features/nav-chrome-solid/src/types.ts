/**
 * Types of `@molecule/app-nav-chrome-solid` — the Solid counterpart of
 * `@molecule/app-nav-chrome-react`, same props and DOM.
 *
 * @module
 */

import type { JSX } from 'solid-js'

/**
 * Nav item shape shared by the top/side/bottom nav shells.
 *
 * @module
 */
export interface NavItem {
  /** Unique id (the list key + active-state matcher). */
  id: string
  /** Display label. */
  label: JSX.Element
  /** Optional leading icon. */
  icon?: JSX.Element
  /**
   * Route target. The shells do NOT render links — every item renders a
   * button and navigation is delegated to `onItemClick`. `to` is carried
   * through untouched for exactly that purpose.
   */
  to?: string
  /** Optional badge / count to the right of the label. */
  badge?: JSX.Element
  /** When true, the item is rendered in a disabled visual state. */
  disabled?: boolean
}

/**
 * A labeled group of {@link NavItem}s rendered as a section in the side nav.
 */
export interface NavGroup {
  /** Group id. */
  id: string
  /** Optional heading above the group. */
  heading?: JSX.Element
  /** Items in this group. */
  items: NavItem[]
}

/** A single navigable link rendered in the footer link row. */
export interface FooterLink {
  /** Link text. */
  label: JSX.Element
  /** `href` target; defaults to `#`. */
  to?: string
}

/** Props for {@link AppShellTopNav}. */
export interface AppShellTopNavProps {
  /** Composable children rendered inside the top navigation bar. */
  children?: JSX.Element
  /** Left-side brand / logo slot. */
  logo?: JSX.Element
  /** Centre nav items (usually the primary app sections). */
  items?: NavItem[]
  /** Which item is currently active (by `id`). */
  activeId?: string
  /** Called when an item is clicked (hand off to your router). */
  onItemClick?: (item: NavItem) => void
  /** Right-side slot — user menu, notifications, theme toggle, etc. */
  right?: JSX.Element
  /** Extra classes. */
  className?: string
}

/** Props for {@link AppShellBottomNav}. */
export interface AppShellBottomNavProps {
  /** Composable children rendered inside the bottom nav bar. */
  children?: JSX.Element
  /** Tab items (typically 3–5 primary destinations; optional when composing with `children`). */
  items?: NavItem[]
  /** Which item is currently active (by `id`). */
  activeId?: string
  /** Called when an item is clicked. */
  onItemClick?: (item: NavItem) => void
  /** Extra classes. */
  className?: string
}

/** Props for {@link AppShellSideNav}. */
export interface AppShellSideNavProps {
  /** Composable children rendered inside the sidebar. */
  children?: JSX.Element
  /** Nav content: either a flat list of items or grouped sections. */
  items?: NavItem[]
  /** Grouped nav sections. */
  groups?: NavGroup[]
  /** Active item id. */
  activeId?: string
  /** Called when a nav item is clicked. */
  onItemClick?: (item: NavItem) => void
  /** Optional header slot (logo, workspace switcher). */
  header?: JSX.Element
  /** Optional footer slot (theme toggle, sign-out). */
  footer?: JSX.Element
  /** Extra classes. */
  className?: string
}

/** Props for {@link AppShellFooter}. */
export interface AppShellFooterProps {
  /** Content to compose directly inside the footer. */
  children?: JSX.Element
  /** Optional brand / logo. */
  logo?: JSX.Element
  /** Optional copyright text. */
  copyright?: JSX.Element
  /** Footer links — rendered in a row. */
  links?: FooterLink[]
  /** Optional right-side slot (locale picker, social icons). */
  right?: JSX.Element
  /** Extra classes. */
  className?: string
}

/** Props for {@link AppShellFooterBrand}. */
export interface AppShellFooterBrandProps {
  /** Region content. */
  children?: JSX.Element
  /** Extra classes on the region. */
  className?: string
  /** Identifier for the region element. */
  dataMolId?: string
}

/** Props for {@link AppShellFooterCopyright}. */
export interface AppShellFooterCopyrightProps {
  /** Region content. */
  children?: JSX.Element
  /** Extra classes on the region. */
  className?: string
  /** Identifier for the region element. */
  dataMolId?: string
}

/** Props for {@link AppShellFooterLinks}. */
export interface AppShellFooterLinksProps {
  /** Region content. */
  children?: JSX.Element
  /** Extra classes on the region. */
  className?: string
  /** Identifier for the region element. */
  dataMolId?: string
}

/** Props for {@link AppShellFooterActions}. */
export interface AppShellFooterActionsProps {
  /** Region content. */
  children?: JSX.Element
  /** Extra classes on the region. */
  className?: string
  /** Identifier for the region element. */
  dataMolId?: string
}
