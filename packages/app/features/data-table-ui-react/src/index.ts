/**
 * React data-table UI primitives (standalone — they render plain table
 * elements and do not require `<Table>` from `@molecule/app-ui-react`).
 *
 * Exports:
 * - `<DataTableCard>` — full polished-pattern data table (card wrapper +
 *   title + uppercase headers + divided rows + loading skeleton + empty
 *   state). Drop-in for the most common dashboard CRUD use case.
 * - `<TableToolbar>` — top chrome with left/right slots + optional filter row.
 * - `<TableEmpty>` — single full-width "no rows" cell for hand-rolled tables.
 * - `<TableFooter>` — bottom bar (left summary + right pagination).
 * - `<RowWithActions>` — `<tr>` wrapper with trailing actions cell and click handler.
 *
 * Use `DataTableCard` for new screens; use the row-level primitives to
 * compose richer custom tables (group-by, expandable rows, etc.).
 *
 * @example
 * ```tsx
 * import { DataTableCard } from '@molecule/app-data-table-ui-react'
 * import { useNavigate, useTranslation } from '@molecule/app-react'
 *
 * type Member = { id: string; name: string; email: string }
 *
 * export function MembersTable({ members }: { members: Member[] }) {
 *   const { t } = useTranslation()
 *   const navigate = useNavigate()
 *   const columns = [
 *     { key: 'name', header: t('members.name', {}, { defaultValue: 'Name' }), cell: (r: Member) => r.name },
 *     { key: 'email', header: t('members.email', {}, { defaultValue: 'Email' }), cell: (r: Member) => r.email },
 *   ]
 *   return (
 *     <DataTableCard
 *       title={t('members.title', {}, { defaultValue: 'Team' })}
 *       columns={columns}
 *       rows={members}
 *       rowKey={(r) => r.id}
 *       onRowClick={(r) => navigate(`/members/${r.id}`)}
 *     />
 *   )
 * }
 * ```
 *
 * @remarks
 * All text (`title`, column `header`s, `emptyMessage`) is consumer-provided —
 * pass translated strings; there is no built-in copy and no locale bond.
 * `DataTableCard`'s chrome uses Tailwind classes with Material-3 theme tokens
 * (`bg-surface-container-lowest`, `divide-surface-container`,
 * `text-on-surface-variant`, …) — the app's Tailwind theme must define those
 * tokens (molecule's default Tailwind ClassMap bond does); with a
 * non-Tailwind ClassMap the card surface, dividers, and skeleton styling
 * drop out. `onRowClick` makes rows pointer-clickable only — add your own
 * keyboard path (e.g. a link/button in a cell) where accessibility matters.
 *
 * @module
 */

export * from './DataTableCard.js'
export * from './RowWithActions.js'
export * from './TableEmpty.js'
export * from './TableFooter.js'
export * from './TableToolbar.js'
