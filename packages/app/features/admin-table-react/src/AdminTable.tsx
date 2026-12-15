/**
 * `<AdminTable>` — generic data table with column defs, optional
 * row-click navigation, bulk-select checkboxes, kebab-menu row actions,
 * and a loading skeleton.
 *
 * @module
 */

import { type JSX, type ReactNode, useState } from 'react'

import { useTranslation } from '@molecule/app-react'
import { getClassMap } from '@molecule/app-ui'
import { Box, CheckField, TableBox, TableCell, Text } from '@molecule/app-ui-react/elements'

import { AdminTableRowActions } from './AdminTableRowActions.js'
import type { AdminTableColumn, AdminTableRowAction } from './types.js'

/** Props for {@link AdminTable}. */
export interface AdminTableProps<T> {
  rows: T[]
  columns: AdminTableColumn<T>[]
  rowKey: (row: T) => string
  loading?: boolean
  skeletonRowCount?: number
  /** Click handler for whole-row navigation. */
  onRowClick?: (row: T) => void
  /** When set, renders a leading checkbox column and tracks selection. */
  bulkSelect?: boolean
  /**
   * Selected row keys. Honored ONLY when `onSelectedIdsChange` is also
   * provided (controlled mode); otherwise selection state is internal.
   */
  selectedIds?: string[]
  /** Selection-change handler — providing it switches selection to controlled mode. */
  onSelectedIdsChange?: (ids: string[]) => void
  /** Kebab menu items. When set, a trailing right-aligned actions column is rendered. */
  rowActions?: AdminTableRowAction<T>[]
  /**
   * Per-row accessible label for the actions menu. When not given, the trigger
   * falls back to the translated default (`adminTable.aria.rowActions`,
   * English `'Row actions'`).
   */
  rowActionsAriaLabel?: (row: T) => string
  /** Slot rendered below the table (typically a `<Pagination>` row). */
  footer?: ReactNode
  className?: string
  /** Optional `data-mol-id` to attach to the rendered `<tbody>` for tests/AI. */
  tbodyDataMolId?: string
  /**
   * Extra content rendered inside the card, below the table and the `footer`.
   * Omitted: nothing extra is rendered.
   */
  children?: ReactNode
}

/** Admin-style data table. */
export function AdminTable<T>({
  rows,
  columns,
  rowKey,
  loading,
  skeletonRowCount = 8,
  onRowClick,
  bulkSelect,
  selectedIds = [],
  onSelectedIdsChange,
  rowActions,
  rowActionsAriaLabel,
  footer,
  className,
  tbodyDataMolId,
  children,
}: AdminTableProps<T>): JSX.Element {
  const cm = getClassMap()
  const { t } = useTranslation()
  const [internalSelected, setInternalSelected] = useState<string[]>([])
  const selected = onSelectedIdsChange ? selectedIds : internalSelected
  const setSelected = (next: string[]): void => {
    if (onSelectedIdsChange) onSelectedIdsChange(next)
    else setInternalSelected(next)
  }
  const totalColCount =
    columns.length + (bulkSelect ? 1 : 0) + (rowActions && rowActions.length > 0 ? 1 : 0)

  return (
    // cm.card() = theme surface + border + radius + shadow (light/dark aware),
    // replacing the old bg-white/rounded-xl/shadow-sm literals. `overflow` has
    // no ClassMap resolver, so it stays inline to clip the rounded corners.
    <Box as="div" className={cm.cn(cm.card(), className)} style={{ overflow: 'hidden' }}>
      {/* border-collapse has no cm token; inline so the row borders render cleanly. */}
      <TableBox
        as="table"
        className={cm.cn(cm.w('full'))}
        webStyle={{ borderCollapse: 'collapse' }}
      >
        <TableBox as="thead">
          <TableBox as="tr" className={cm.cn(cm.surfaceSecondary, cm.textMuted, cm.borderB)}>
            {bulkSelect ? (
              <TableCell as="th" className={cm.cn(cm.sp('py', 3), cm.sp('px', 6), cm.w(8))}>
                {/* The checkbox column has no visible header text; this names it. */}
                <Text as="span" className={cm.cn(cm.srOnly)}>
                  {t('adminTable.aria.selectColumn', undefined, { defaultValue: 'Select' })}
                </Text>
              </TableCell>
            ) : null}
            {columns.map((col) => (
              <TableCell
                as="th"
                key={col.id}
                className={cm.cn(
                  cm.sp('py', 3),
                  cm.sp('px', 6),
                  cm.textSize('xs'),
                  cm.fontWeight('bold'),
                  cm.uppercase,
                  cm.trackingWide,
                  col.align === 'right'
                    ? cm.textRight
                    : col.align === 'center'
                      ? cm.textCenter
                      : '',
                  col.headerClassName,
                )}
              >
                {col.header}
              </TableCell>
            ))}
            {rowActions && rowActions.length > 0 ? (
              <TableCell
                as="th"
                className={cm.cn(cm.sp('py', 3), cm.sp('px', 6), cm.w(12), cm.textRight)}
              >
                {/* The actions column has no visible header text; this names it. */}
                <Text as="span" className={cm.cn(cm.srOnly)}>
                  {t('adminTable.aria.actionsColumn', undefined, { defaultValue: 'Actions' })}
                </Text>
              </TableCell>
            ) : null}
          </TableBox>
        </TableBox>
        {/* Row separators come from cm.tableRow / cm.borderB (theme border), not a light-only divide. */}
        <TableBox as="tbody" data-mol-id={tbodyDataMolId}>
          {loading
            ? Array.from({ length: skeletonRowCount }).map((_, i) => (
                <TableBox as="tr" key={i} className={cm.cn(cm.borderB)}>
                  {Array.from({ length: totalColCount }).map((__, j) => (
                    <TableCell as="td" key={j} className={cm.cn(cm.sp('py', 4), cm.sp('px', 6))}>
                      <Box as="div" className={cm.cn(cm.h(4), cm.w(24), cm.skeleton())} />
                    </TableCell>
                  ))}
                </TableBox>
              ))
            : rows.map((row) => {
                const id = rowKey(row)
                const isSelected = selected.includes(id)
                return (
                  <TableBox
                    as="tr"
                    key={id}
                    data-mol-id={`admin-table-row-${id}`}
                    tabIndex={onRowClick ? 0 : undefined}
                    onClick={onRowClick ? () => onRowClick(row) : undefined}
                    onKeyDown={
                      onRowClick
                        ? (e) => {
                            // A key pressed inside a row control (the checkbox,
                            // the actions trigger) belongs to that control and
                            // bubbles here; activate the row only for its own keys.
                            if (e.target !== e.currentTarget) return
                            if (e.key === 'Enter' || e.key === ' ') {
                              e.preventDefault()
                              onRowClick(row)
                            }
                          }
                        : undefined
                    }
                    // cm.tableRow = border-b + transition + theme hover surface.
                    className={cm.cn(cm.tableRow, onRowClick ? cm.tableRowClickable : '')}
                  >
                    {bulkSelect ? (
                      <TableCell as="td" className={cm.cn(cm.sp('py', 4), cm.sp('px', 6))}>
                        <CheckField
                          as="input"
                          type="checkbox"
                          checked={isSelected}
                          aria-label={t('adminTable.aria.selectRow', undefined, {
                            defaultValue: 'Select row',
                          })}
                          data-mol-id={`admin-table-select-${id}`}
                          onChange={(e) => e.stopPropagation()}
                          onCheckedChange={(checked) =>
                            setSelected(
                              checked ? [...selected, id] : selected.filter((x) => x !== id),
                            )
                          }
                          onClick={(e) => e.stopPropagation()}
                          // cm.checkbox() = themed control (border/focus ring), no light-only literals.
                          className={cm.checkbox()}
                        />
                      </TableCell>
                    ) : null}
                    {columns.map((col) => (
                      <TableCell
                        as="td"
                        key={col.id}
                        className={cm.cn(
                          cm.sp('py', 4),
                          cm.sp('px', 6),
                          col.align === 'right'
                            ? cm.textRight
                            : col.align === 'center'
                              ? cm.textCenter
                              : '',
                          col.className,
                        )}
                      >
                        {col.render(row)}
                      </TableCell>
                    ))}
                    {rowActions && rowActions.length > 0 ? (
                      <TableCell
                        as="td"
                        className={cm.cn(cm.sp('py', 4), cm.sp('px', 6), cm.textRight)}
                      >
                        <AdminTableRowActions
                          row={row}
                          actions={rowActions}
                          stopActionPropagation={Boolean(onRowClick)}
                          ariaLabel={rowActionsAriaLabel?.(row)}
                        />
                      </TableCell>
                    ) : null}
                  </TableBox>
                )
              })}
        </TableBox>
      </TableBox>
      {footer ?? null}
      {children}
    </Box>
  )
}

export default AdminTable
