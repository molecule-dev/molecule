/**
 * React PaginationBar: page-window, "Showing X to Y of Z" text, and optional
 * page-size selector.
 *
 * Built on `<Button>` and `<Select>` from `@molecule/app-ui-react` so it
 * inherits the wired ClassMap styling. Apps drive the i18n noun via the
 * `showingKey` prop ("Showing 1 to 10 of 123 tags" vs. "orders"): the key
 * takes `start`, `end`, and `total` interpolation values.
 *
 * @example
 * ```tsx
 * // Routable list page: back pagination with the URL via useListRoute() so
 * // reload, shared links, and Back/Forward preserve the active page.
 * import { useListRoute } from '@molecule/app-react'
 * import { PaginationBar } from '@molecule/app-pagination-bar-react'
 *
 * function OrderListPage({ total }: { total: number }) {
 *   const list = useListRoute({ pageSize: 10 })
 *   return (
 *     <PaginationBar
 *       page={list.page}
 *       totalPages={Math.max(1, Math.ceil(total / list.pageSize))}
 *       pageSize={list.pageSize}
 *       total={total}
 *       onPageChange={list.setPage}
 *     />
 *   )
 * }
 * ```
 *
 * @remarks
 * For routable list pages, keep `page` and `onPageChange` URL-backed via
 * `useListRoute()` (from `@molecule/app-react` or `@molecule/app-routing-react-router`;
 * pass distinct `pageParam` names when a page renders multiple independent pagers).
 * Local React state (`useState`) is only for embedded non-route controls such as
 * modals, pickers, or preview widgets that do not own a URL.
 *
 * Companion locale bond: `@molecule/app-locales-pagination-bar` (keys
 * `pagination.previous`, `pagination.next`, `pagination.pageSize`, plus your
 * `showingKey`). The page-size `<Select>` is hidden unless BOTH
 * `pageSizeOptions` and `onPageSizeChange` are supplied; when shown it wires
 * the `<Select>`'s typed `onValueChange` and parses the selected value to a
 * number, so `onPageSizeChange` always receives a real page size (e.g. `25`),
 * never `NaN`. Requires the app-react i18n provider and a wired ClassMap bond.
 * Distinct from `@molecule/app-ui-react`'s lower-level `<Pagination>` (page
 * window only: no showing-text or size selector).
 *
 * @module
 */

export * from './PaginationBar.js'
