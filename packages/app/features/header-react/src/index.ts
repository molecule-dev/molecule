/**
 * Top app-shell header with a branded logo and `appName` on the left, plus
 * slotted actions (navigation, theme toggle, extra actions, user menu) on the
 * right. Also exports compound regions (`AppHeaderBrand`, `AppHeaderNav`,
 * `AppHeaderActions`) for custom header composition.
 *
 * `AppHeader` props (`AppHeaderProps`):
 * - `appName?: string`: brand text next to the logo (optional when composing via `children`).
 * - `brandTo?: string`: router destination for the brand `<Link>` (default `'/'`).
 * - `logoSrc?: string`: logo image source (default `'/logo.svg'`, scaffolded by `mlcl` into `public/`).
 * - `logoSize?: number`: square logo width and height in pixels (default `30`).
 * - `brandClassName?: string`: extra class on the brand `<Link>`.
 * - `navigation?: AppHeaderNavigation`: primary landmark with shape
 *   `{ label: string; links: Readonly<Record<string, (Omit<ElementLinkProps, 'to' | 'children'> & { children: ReactNode }) | undefined>>; className?: string; listClassName?: string; itemClassName?: string }`.
 *   When provided, the inner container renders as `<nav aria-label={navigation.label}>`
 *   with a `<ul>` containing one `<li><Link {...link} to={to} /></li>` per defined entry
 *   (`undefined` entries are skipped so conditional spreads work). Group any icon or
 *   avatar with its label inside `children` so they share one link.
 * - `themeToggle?: ReactNode`: right-side theme toggle slot. Omitting it (or passing an
 *   empty non-rendering value such as `undefined`, `false`, `''`, or `[]`) renders a
 *   default wrapper around `<ThemeToggle />` from `@molecule/app-ui-react` that mounts
 *   only when BOTH `ThemeProvider` and `I18nProvider` from `@molecule/app-react` are
 *   present above the header (silently omitted without throwing otherwise). Pass
 *   `themeToggle={null}` to force-hide it even when both providers are mounted, or pass
 *   a custom `ReactNode` to replace it.
 * - `extraActions?: ReactNode`: extra right-side controls rendered between `themeToggle` and `userMenu`.
 * - `userMenu?: ReactNode`: right-side user menu slot (typically `<UserMenu>...</UserMenu>`
 *   from `@molecule/app-ui-react`, which takes its settings panel as `children` and closes
 *   via `usePanelClose()`).
 * - `fixed?: boolean`: applies `cm.headerFixed` alongside `cm.headerBar` on `<header>`
 *   (default `true`; pass `false` to omit `cm.headerFixed`).
 * - `children?: ReactNode`: custom inner content. Passing only `children` (with no
 *   `appName`, `navigation`, `themeToggle`, `extraActions`, or `userMenu`) skips the
 *   default brand link and right-side slot wrapper so `AppHeaderBrand`, `AppHeaderNav`,
 *   and `AppHeaderActions` control the full bar. Passing `children` alongside any slot
 *   prop renders `children` between the brand link and the right-side actions cluster.
 * - `className?: string`: extra classes on `<header>`.
 * - `innerClassName?: string`: extra classes on the inner `<div|nav>` container (composed with `cm.headerInner` and `navigation?.className`).
 * - `dataMolId?: string`: sets `data-mol-id` on `<header>`.
 *
 * Pair with `@molecule/app-shell-layout-react`'s `<AppShellLayout>` to assemble a full shell.
 *
 * @example
 * ```tsx
 * import { AppHeader } from '@molecule/app-header-react'
 *
 * function WorkspaceHeader({
 *   account,
 *   labels,
 * }: {
 *   account: { href: string; name: string; avatarSrc: string } | null
 *   labels: { primary: string; notebooks: string; settings: string; signIn: string }
 * }) {
 *   return (
 *     <AppHeader
 *       appName="Bearing"
 *       brandTo="/"
 *       brandClassName="wordmark"
 *       themeToggle={null}
 *       navigation={{
 *         label: labels.primary,
 *         links: {
 *           '/notebooks': { children: labels.notebooks },
 *           ...(account
 *             ? {
 *                 [account.href]: {
 *                   children: (
 *                     <>
 *                       <img src={account.avatarSrc} alt="" />
 *                       {account.name}
 *                     </>
 *                   ),
 *                 },
 *                 '/settings': { children: labels.settings },
 *               }
 *             : { '/sign-in': { children: labels.signIn } }),
 *         },
 *       }}
 *     />
 *   )
 * }
 * ```
 *
 * @example
 * ```tsx
 * import { AppHeader } from '@molecule/app-header-react'
 * import { UserMenu } from '@molecule/app-ui-react'
 *
 * function Shell() {
 *   // UserMenu takes its settings panel as children (no renderPanel prop);
 *   // panel content dismisses the drawer via usePanelClose().
 *   return (
 *     <AppHeader
 *       appName="Bearing"
 *       userMenu={
 *         <UserMenu>
 *           <div>Your settings panel here</div>
 *         </UserMenu>
 *       }
 *     />
 *   )
 * }
 * ```
 *
 * @remarks
 * - Router requirement: whenever the default brand link or `navigation` renders,
 *   `<Link>` from `@molecule/app-ui-react/elements` requires an enclosing
 *   `RouterProvider` from `@molecule/app-react`.
 * - `themeToggle` default vs `null`: omitted `themeToggle` probes `ThemeContext` and
 *   `I18nContext` via `useContext` and renders `<ThemeToggle />` only when both
 *   providers exist (never throws if absent). Pass `themeToggle={null}` to suppress
 *   it even when both providers are mounted.
 * - `fixed` and layout offset: `fixed` defaults to `true` and adds `cm.headerFixed`.
 *   The concrete CSS depends on the bonded ClassMap (in `@molecule/app-ui-tailwind`,
 *   `cm.headerFixed` is `'top-0 left-0 right-0 w-full'` with no `position` utility, so
 *   the header flows normally unless you add `sticky` or `fixed` via `className` and
 *   add matching top offset to the page content; in NativeWind it is `absolute`). Pass
 *   `fixed={false}` to omit `cm.headerFixed`.
 * - Styling routes through ClassMap tokens (`cm.headerBar`, `cm.headerFixed`,
 *   `cm.headerInner`, `cm.logoText`) and requires a bonded ClassMap.
 *
 * @module
 */
export * from './AppHeader.js'
