/**
 * `@molecule/app-admin-table-react` — generic admin-style data table.
 * Define columns, optionally enable row-click navigation, bulk-select
 * checkboxes, and a row-actions kebab menu; supply a pagination footer
 * via the `footer` slot.
 *
 * Generalised from the AdminProductsTable / AdminOrdersTable shapes in
 * the online-store flagship — the table itself is the reusable
 * primitive; product-specific cells (sale price, stock badges) stay in
 * the consumer.
 *
 * @example
 * ```tsx
 * import { AdminTable, type AdminTableColumn } from '@molecule/app-admin-table-react'
 *
 * interface Product {
 *   id: string
 *   name: string
 *   price: number
 *   stock: number
 * }
 *
 * const columns: AdminTableColumn<Product>[] = [
 *   { id: 'name', header: 'Product', render: (p) => <span>{p.name}</span> },
 *   { id: 'price', header: 'Price', render: (p) => `$${(p.price / 100).toFixed(2)}`, align: 'right' },
 *   { id: 'stock', header: 'Stock', render: (p) => <span>{p.stock} in stock</span> },
 * ]
 *
 * export function ProductsTable({ products, loading }: { products: Product[]; loading: boolean }) {
 *   return (
 *     <AdminTable
 *       rows={products}
 *       columns={columns}
 *       rowKey={(p) => p.id}
 *       loading={loading}
 *       bulkSelect
 *       rowActions={[{ label: 'Edit', onSelect: (p) => console.log(p.id) }]}
 *     />
 *   )
 * }
 * ```
 *
 * @remarks
 * - Requires the Material Symbols Outlined font (row-actions kebab icon) —
 *   load it via an `@molecule/app-fonts-*` bond or a font link.
 * - Styling resolves entirely through the ClassMap bond (`getClassMap()` /
 *   `cm.*`): surfaces, borders, text, and hover all use theme tokens, so the
 *   table renders correctly in both light and dark themes with no per-app
 *   restyling.
 * - `selectedIds` is honored only together with `onSelectedIdsChange`
 *   (controlled selection); omit both for internal selection state.
 *
 * @module
 */

export * from './AdminTable.js'
export * from './AdminTableRowActions.js'
export * from './types.js'
