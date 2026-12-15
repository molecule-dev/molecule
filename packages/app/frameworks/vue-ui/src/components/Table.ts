/**
 * Vue Table UI component with UIClassMap-driven styling.
 *
 * @module
 */

import { defineComponent, h, isVNode, type PropType, type VNodeChild } from 'vue'

import type { Size } from '@molecule/app-ui'
import { getClassMap } from '@molecule/app-ui'
import { toChildArray, useTranslation } from '@molecule/app-vue'

import type { TableColumn, TableProps } from '../types.js'
import { childProp, classOf, defaultChildren, restAttrs, styleOf } from '../utilities/attrs.js'
import { useElementRef } from '../utilities/elementRef.js'
import { renderIcon } from '../utilities/renderIcon.js'
import { setDisplayName } from './displayName.js'
import { Spinner } from './Spinner.js'

/** Render unformatted row values only when Vue accepts them as children. */
function cellNode(value: unknown): VNodeChild {
  if (typeof value === 'string' || typeof value === 'number' || isVNode(value)) return value
  if (typeof value === 'bigint') return String(value)
  if (Array.isArray(value)) return value.map(cellNode)
  return null
}

/**
 * Vue Table UI component with UIClassMap-driven styling.
 *
 * Faithful port of `@molecule/app-ui-react`'s Table: a wrapper div holding the
 * optional loading overlay (a large Spinner) and the table itself; a column's
 * `render` function (or plain field value) fills each cell, sorting is
 * announced per header through `aria-sort`, and an empty `data` array renders
 * the `emptyContent` node (or the localized empty message) in a full-width
 * cell. Row click (`rowClick`, React's `onRowClick`) receives the row and its
 * index; header click (`sort`, React's `onSort`) receives the column key and
 * the next direction.
 */
export const Table = defineComponent({
  name: 'MTable',
  inheritAttrs: false,
  props: {
    children: childProp,
    data: {
      type: Array as PropType<Record<string, unknown>[]>,
      required: true,
    },
    columns: {
      type: Array as PropType<TableColumn<Record<string, unknown>>[]>,
      required: true,
    },
    onSort: Function as PropType<TableProps<Record<string, unknown>>['onSort']>,
    onRowClick: Function as PropType<TableProps<Record<string, unknown>>['onRowClick']>,
    rowKey: [String, Function] as PropType<
      string | ((row: Record<string, unknown>) => string | number)
    >,
    bordered: {
      type: Boolean,
      default: false,
    },
    striped: {
      type: Boolean,
      default: false,
    },
    hoverable: {
      type: Boolean,
      default: true,
    },
    size: String as PropType<Size>,
    emptyContent: childProp,
    loading: {
      type: Boolean,
      default: false,
    },
    sort: Object as PropType<TableProps<Record<string, unknown>>['sort']>,
    className: String,
    style: [String, Object] as PropType<TableProps<Record<string, unknown>>['style']>,
    testId: String,
  },
  setup(props, { attrs, slots, expose }) {
    const cm = getClassMap()
    const { t } = useTranslation()
    // The `<table>` is React's `forwardRef` target, not the wrapper div.
    const element = useElementRef<HTMLTableElement>(expose)

    const getRowKey = (row: Record<string, unknown>, index: number): string | number => {
      if (typeof props.rowKey === 'function') {
        return props.rowKey(row)
      }
      if (props.rowKey) {
        const key = row[props.rowKey]
        if (typeof key === 'string' || typeof key === 'number') return key
      }
      return index
    }

    const getCellValue = (
      row: Record<string, unknown>,
      column: TableColumn<Record<string, unknown>>,
      index: number,
    ): VNodeChild => {
      if (column.render) {
        return column.render(row[column.key], row, index)
      }
      return cellNode(row[column.key])
    }

    const handleSort = (column: TableColumn<Record<string, unknown>>): void => {
      if (!column.sortable || !props.onSort) return

      const key = column.key
      const currentDirection = props.sort?.key === key ? props.sort.direction : undefined
      const newDirection = currentDirection === 'asc' ? 'desc' : 'asc'
      props.onSort(key, newDirection)
    }

    return () => {
      const tableClasses = cm.cn(
        cm.table,
        props.bordered && cm.tableBordered,
        ...classOf(props.className, attrs),
      )

      const emptyContentNode = props.emptyContent ?? slots.emptyContent?.()
      const emptyContent = toChildArray(emptyContentNode).length > 0 ? emptyContentNode : undefined

      return h('div', { class: cm.tableWrapper }, [
        props.loading && h('div', { class: cm.tableLoadingOverlay }, h(Spinner, { size: 'lg' })),
        h(
          'table',
          {
            ref: element,
            class: tableClasses,
            style: styleOf(props.style, attrs),
            'data-testid': props.testId,
            // Every other declared prop (id, title, aria-*, data-*, automationId
            // as data-mol-id, the DOM event handlers) reaches the table.
            ...restAttrs(attrs),
          },
          [
            h('thead', { class: cm.tableHeader }, [
              h(
                'tr',
                { class: cm.tableRow },
                props.columns.map((column) =>
                  h(
                    'th',
                    {
                      key: column.key,
                      class: cm.cn(
                        cm.tableHead,
                        column.align === 'center' && cm.textCenter,
                        column.align === 'right' && cm.textRight,
                        column.sortable && cm.tableHeadSortable,
                      ),
                      style: { width: column.width },
                      onClick: () => column.sortable && handleSort(column),
                      'aria-sort': column.sortable
                        ? props.sort?.key === column.key
                          ? props.sort.direction === 'asc'
                            ? 'ascending'
                            : 'descending'
                          : 'none'
                        : undefined,
                    },
                    [
                      h('div', { class: cm.tableSortWrapper }, [
                        column.header,
                        column.sortable &&
                          props.sort?.key === column.key &&
                          h(
                            'span',
                            { class: cm.tableSortIcon },
                            props.sort.direction === 'asc'
                              ? renderIcon('chevron-up', cm.iconSm)
                              : renderIcon('chevron-down', cm.iconSm),
                          ),
                      ]),
                    ],
                  ),
                ),
              ),
            ]),
            h(
              'tbody',
              { class: cm.tableBody },
              props.data.length === 0
                ? [
                    h('tr', [
                      h(
                        'td',
                        {
                          colspan: props.columns.length,
                          class: cm.tableEmptyCell,
                        },
                        emptyContent ||
                          t('ui.table.empty', undefined, { defaultValue: 'No data available' }),
                      ),
                    ]),
                  ]
                : props.data.map((row, rowIndex) =>
                    h(
                      'tr',
                      {
                        key: getRowKey(row, rowIndex),
                        class: cm.cn(
                          cm.tableRow,
                          props.striped && rowIndex % 2 === 1 && cm.tableRowStriped,
                          props.hoverable && cm.tableRowHoverable,
                          !!props.onRowClick && cm.tableRowClickable,
                        ),
                        onClick: () => props.onRowClick?.(row, rowIndex),
                      },
                      props.columns.map((column) =>
                        h(
                          'td',
                          {
                            key: column.key,
                            class: cm.cn(
                              cm.tableCell,
                              column.align === 'center' && cm.textCenter,
                              column.align === 'right' && cm.textRight,
                            ),
                          },
                          getCellValue(row, column, rowIndex) ?? undefined,
                        ),
                      ),
                    ),
                  ),
            ),
          ],
        ),
        ...(defaultChildren(slots.default, props.children) ?? []),
      ])
    }
  },
})

setDisplayName(Table, 'Table')
