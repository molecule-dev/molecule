/**
 * React top-level app shell layout exporting `<AppShellLayout>` and
 * `AppShellLayoutProps` (there is no `AppLayout` export and no `sidebar` prop).
 *
 * Renders a top-header, main-content, footer page frame styled via the bonded
 * ClassMap:
 * ```tsx
 * <Box as="div" className={cm.cn(cm.page, cm.appLayout, className)} data-mol-id={dataMolId}>
 *   {header}
 *   <main className={mainClassName}>
 *     <Container maxWidth={maxWidth} className={containerClassName}>{children}</Container>
 *   </main>
 *   {footer}
 * </Box>
 * ```
 *
 * `AppShellLayoutProps`:
 * - `header?: ReactNode`: optional header slot rendered first, as-is, with no added positioning.
 * - `footer?: ReactNode`: optional footer slot rendered last, as-is, with no added positioning.
 * - `children: ReactNode` (required): main page content inside `<main><Container>` (typically `<RoutedView />` from `@molecule/app-react`, though any content works).
 * - `maxWidth?: 'sm' | 'md' | 'lg' | 'xl' | '2xl' | 'full' | string`: passed to `<Container>` from `@molecule/app-ui-react` (defaults to `'xl'`). Named widths (`'xs'`, `'sm'`, `'md'`, `'lg'`, `'xl'`, `'2xl'`, `'full'`) map to `cm.container({ size })`; any other CSS length string (such as `'960px'` or `'64rem'`) applies as inline `maxWidth`. `Container` centers horizontally by default.
 * - `className?: string`: extra classes merged onto the outer wrapper `<div>`.
 * - `mainClassName?: string`: extra classes on `<main>` (omitted by default, so `<main>` has no padding or class attribute).
 * - `containerClassName?: string`: extra classes forwarded to the inner `<Container>` element.
 * - `dataMolId?: string`: sets `data-mol-id` on the outer wrapper `<div>`.
 *
 * @example
 * ```tsx
 * import { RoutedView } from '@molecule/app-react'
 * import { AppShellLayout } from '@molecule/app-shell-layout-react'
 * import { getClassMap } from '@molecule/app-ui'
 *
 * import { AppFooter } from './AppFooter.js'
 * import { AppHeader } from './AppHeader.js'
 *
 * export function Shell() {
 *   const cm = getClassMap()
 *   return (
 *     <AppShellLayout
 *       header={<AppHeader />}
 *       footer={<AppFooter />}
 *       maxWidth="xl"
 *       mainClassName={cm.sp('py', 8)}
 *     >
 *       <RoutedView />
 *     </AppShellLayout>
 *   )
 * }
 * ```
 *
 * @remarks
 * - **ClassMap required, no router or i18n dependency:** the outer frame calls
 *   `getClassMap()` for `cm.page` and `cm.appLayout`, and `<Container>` calls
 *   `getClassMap()` for `cm.container(...)` and `cm.mxAuto`. Rendering throws
 *   without a bonded ClassMap.
 * - **No automatic header offset:** `header` and `footer` render in flow with
 *   no wrapper or positioning. In `@molecule/app-ui-tailwind`, `cm.appLayout`
 *   provides `min-h-screen px-[15px] pb-[55px]` with zero top padding. If your
 *   header uses `position: fixed`, pass top padding through `mainClassName` or
 *   `className`.
 * - **Main padding:** `<main>` carries no padding or class attribute by default;
 *   pass `mainClassName` (for example, `cm.sp('py', 8)`) for vertical rhythm.
 * - **Sidebar layouts:** this package has no `sidebar` slot. Use the sibling
 *   `@molecule/app-sidebar-layout-react` for a left-sidebar shell, or compose
 *   a multi-column layout inside `children`.
 *
 * @module
 */

export * from './AppShellLayout.js'
