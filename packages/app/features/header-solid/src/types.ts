import type { JSX } from 'solid-js'

import type { LinkProps } from '@molecule/app-solid'

/** A primary navigation landmark with one link per declared destination. */
export interface AppHeaderNavigation {
  /** Accessible name for the navigation landmark. */
  label: string
  /**
   * Router destinations mapped to anchor props. Put a destination's icon and text in
   * the same children so they share one native link and one keyboard stop. The
   * anchor's class is `className`, as in React's entries.
   */
  links: Readonly<
    Record<
      string,
      | (Omit<LinkProps, 'to' | 'children' | 'class'> & {
          children: JSX.Element
          className?: string
        })
      | undefined
    >
  >
  /** Additional class on the native nav element. */
  className?: string
  /** Additional class on the links' list. */
  listClassName?: string
  /** Additional class on each list item. */
  itemClassName?: string
}

/** Props for the {@link AppHeader} component. */
export interface AppHeaderProps {
  /** Brand display name shown next to the logo. Optional when composing via `children`. */
  appName?: string
  /** Logo image source. Defaults to `/logo.svg` (the convention scaffolded by mlcl). */
  logoSrc?: string
  /** Logo size in pixels (square). Defaults to 30 to match the flagship-app convention. */
  logoSize?: number
  /** Path the brand link navigates to. Defaults to `/`. */
  brandTo?: string
  /** Additional class on the brand anchor. */
  brandClassName?: string
  /** Primary destinations, such as public links or links for the current session. */
  navigation?: AppHeaderNavigation
  /** Slot for the right-side user menu — typically `<UserMenu />` from `@molecule/app-ui-solid`. */
  userMenu?: JSX.Element
  /**
   * Theme toggle slot. Defaults to a resilient wrapper around
   * `<ThemeToggle />` (from `@molecule/app-ui-solid`) that renders the toggle
   * ONLY when `@molecule/app-solid`'s `ThemeProvider` + `I18nProvider` are both
   * mounted above the header, and omits it (never throws) when they are not —
   * so the header renders out of the box even before theme/i18n are wired.
   * Pass `null` to force-hide it, or your own component (e.g. an icon-bonded
   * variant) to override.
   */
  themeToggle?: JSX.Element | null
  /** Optional extra actions rendered between the theme toggle and the user menu. */
  extraActions?: JSX.Element
  /**
   * Apply `cm.headerFixed` for sticky/fixed positioning. Defaults to `true`,
   * matching the flagship-app convention. Set to `false` for a non-sticky header.
   */
  fixed?: boolean
  /** Custom composable content rendered inside the header bar. */
  children?: JSX.Element
  /** Extra className on the outer `<header>` (composed with `cm.headerBar` + optional `cm.headerFixed`). */
  className?: string
  /** Extra className on the inner header container (composed with `cm.headerInner`, e.g. to span full width). */
  innerClassName?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props for {@link AppHeaderBrand}. */
export interface AppHeaderBrandProps {
  /** Brand logo and title content. */
  children?: JSX.Element
  /** Extra classes. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props for {@link AppHeaderNav}. */
export interface AppHeaderNavProps {
  /** Primary navigation links or items. */
  children?: JSX.Element
  /** Extra classes. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props for {@link AppHeaderActions}. */
export interface AppHeaderActionsProps {
  /** Action controls (theme toggle, menus, buttons). */
  children?: JSX.Element
  /** Extra classes. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}
