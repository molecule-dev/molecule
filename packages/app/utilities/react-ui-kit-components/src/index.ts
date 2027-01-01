/**
 * The component trees shared by the React and React Native UI kits.
 *
 * ### Pagination Accessible Labels & `useListRoute` Contract
 *
 * `Pagination` (re-exported by `@molecule/app-ui-react` and `@molecule/app-ui-react-native`)
 * renders its own `<nav role="navigation">` landmark and button controls with these default
 * accessible `aria-label` strings (localized via `useTranslation()`, overridable via `labels`):
 * - Landmark (`labels.nav`): `"Pagination"` (`ui.pagination.nav`)
 * - Previous button (`labels.previous`): `"Go to previous page"` (`ui.pagination.previous`)
 * - Next button (`labels.next`): `"Go to next page"` (`ui.pagination.next`)
 * - First button (`labels.first`, when `showFirstLast` is `true`): `"Go to first page"` (`ui.pagination.first`)
 * - Last button (`labels.last`, when `showFirstLast` is `true`): `"Go to last page"` (`ui.pagination.last`)
 * - Page number buttons (`labels.goToPage`): `"Go to page {{page}}"` (`ui.pagination.goToPage`, with `aria-current="page"` on the active page)
 *
 * Tests querying default buttons must match `"Go to next page"` / `"Go to previous page"`
 * (not `"Next page"` / `"Previous page"`) unless custom `labels` are passed. Compose with
 * `useListRoute` (`page={list.page}`, `totalPages={Math.ceil(total / list.pageSize)}`,
 * `onChange={list.setPage}`) outside `items.length > 0` (gate on `totalPages > 1 || list.page > 1`)
 * so URL page state persists across reloads and empty page 2+ keeps Previous/First enabled.
 * Never wrap `<Pagination>` inside another `<nav>`.
 *
 * @example
 * ```typescript
 * import { createKit, type KitHosts } from '@molecule/app-react-ui-kit-components'
 *
 * export function buildUiKit(hosts: KitHosts) {
 *   const { Alert, Avatar, Checkbox, Pagination, Select, Switch, Tabs, Toast } = createKit(hosts)
 *   return { Alert, Avatar, Checkbox, Pagination, Select, Switch, Tabs, Toast }
 * }
 * ```
 *
 * @example
 * ```tsx
 * // Pagination with URL-backed useListRoute state and optional custom accessible labels:
 * import { createDomKit } from '@molecule/app-react-ui-kit-components/dom'
 *
 * const { Pagination } = createDomKit()
 *
 * export function CatalogPager({
 *   page,
 *   pageSize,
 *   total,
 *   setPage,
 * }: {
 *   page: number
 *   pageSize: number
 *   total: number
 *   setPage: (next: number) => void
 * }) {
 *   const totalPages = Math.ceil(total / pageSize)
 *   if (totalPages <= 1 && page <= 1) return null
 *   return (
 *     <Pagination
 *       page={page}
 *       totalPages={totalPages}
 *       onChange={setPage}
 *       labels={{
 *         nav: 'Catalog pages',
 *         previous: 'Go to previous page',
 *         next: 'Go to next page',
 *       }}
 *     />
 *   )
 * }
 * ```
 *
 * @remarks Render these components through the public UI kit for your app. Each kit binds
 * the same trees to its renderer's elements, form controls, and overlay platform.
 *
 * @module
 */

export type { ReactSelectProps } from './components/Select.js'
export * from './hosts.js'
export * from './kit.js'
export * from './types.js'
