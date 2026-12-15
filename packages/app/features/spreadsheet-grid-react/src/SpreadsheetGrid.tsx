import {
  type ReactElement,
  type ReactNode,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react'

import { copyTextWithFallback } from '@molecule/app-clipboard'
import { useTranslation } from '@molecule/app-react'
import {
  type ElementDragPoint,
  type ElementHandle,
  getClassMap,
  type KitKeyboardEvent,
  type ScrollOffset,
  type WebStyle,
} from '@molecule/app-ui'
import { Box, ScrollArea, Text, TextField } from '@molecule/app-ui-react/elements'

import type { CellMap, CellRef, CellValue, SpreadsheetSelection } from './types.js'
import {
  cellRef,
  columnLetter,
  computeVisibleRange,
  formatCellValue,
  isInSelection,
  normalizeSelection,
  parseClipboardTsv,
  serializeSelectionTsv,
} from './utilities.js'

/**
 * Props for `<SpreadsheetGrid>`.
 */
export interface SpreadsheetGridProps {
  /** Total number of rows in the grid. */
  rows: number
  /** Total number of columns in the grid. */
  columns: number
  /** Sparse cell-data map. Cells not present render as empty. */
  cells: CellMap
  /** Called when the user commits an edit (Enter, Tab, or focus loss). */
  onCellChange: (ref: CellRef, value: CellValue) => void
  /** Current selection. */
  selection: SpreadsheetSelection
  /** Called when the user changes the selection (click, drag, Shift+click). */
  onSelectionChange: (selection: SpreadsheetSelection) => void
  /** Number of rows frozen at the top (default `0`). */
  frozenRows?: number
  /** Number of columns frozen on the left (default `0`). */
  frozenCols?: number
  /** Per-cell width in pixels (default `96`). */
  cellWidth?: number
  /** Per-cell height in pixels (default `28`). */
  cellHeight?: number
  /** Width of the row-number gutter on the left (default `48`). */
  gutterWidth?: number
  /** Height of the column-letter header (default `28`). */
  headerHeight?: number
  /** Visible viewport width in pixels (default `720`). */
  viewportWidth?: number
  /** Visible viewport height in pixels (default `360`). */
  viewportHeight?: number
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
  /**
   * Optional cell renderer. Receives the cached display string plus the
   * raw value. Defaults to plain text. Use to render formula results
   * (`'=A1+B1'` → evaluated number) or custom formatting.
   */
  renderCell?: (value: CellValue | undefined, ref: CellRef) => ReactElement | string
  /** Extra classes merged onto the grid root element. */
  className?: string
  /** Optional children rendered inside the grid container. */
  children?: ReactNode
}

/**
 * High-performance virtualized spreadsheet cell grid.
 *
 * Renders an `rows × columns` grid backed by a sparse `Map<cellRef, value>`,
 * with frozen rows/columns, range selection (click + drag, Shift+click),
 * copy/paste through `@molecule/app-clipboard` as TSV, and in-cell editing
 * (double-click → input; Enter commits, Escape cancels).
 *
 * Only the cells inside the visible viewport (plus a small overscan
 * margin) are rendered, so 10k × 10k grids stay responsive.
 *
 * Pairs with `@molecule/api-formula-engine` for formula evaluation —
 * pass an evaluated `cells` map and a `renderCell` that can look up
 * formula results.
 *
 * @param props - Component props (see {@link SpreadsheetGridProps}).
 * @returns The rendered grid.
 */
export function SpreadsheetGrid(props: SpreadsheetGridProps): ReactElement {
  const {
    rows,
    columns,
    cells,
    onCellChange,
    selection,
    onSelectionChange,
    frozenRows = 0,
    frozenCols = 0,
    cellWidth = 96,
    cellHeight = 28,
    gutterWidth = 48,
    headerHeight = 28,
    viewportWidth = 720,
    viewportHeight = 360,
    dataMolId,
    renderCell,
    className,
    children,
  } = props
  const cm = getClassMap()
  const { t } = useTranslation()

  const editInputRef = useRef<ElementHandle>(null)
  const range = useRef<SpreadsheetSelection>(null)
  const [offset, setOffset] = useState<ScrollOffset>({ x: 0, y: 0 })
  const currentOffset = useRef(offset)
  const { x: scrollLeft, y: scrollTop } = offset
  const [editing, setEditing] = useState<{ row: number; col: number; draft: string } | null>(null)

  const frozenRowsHeight = frozenRows * cellHeight
  const frozenColsWidth = frozenCols * cellWidth
  const scrollableViewportWidth = Math.max(0, viewportWidth - gutterWidth - frozenColsWidth)
  const scrollableViewportHeight = Math.max(0, viewportHeight - headerHeight - frozenRowsHeight)

  const [colStart, colEnd] = useMemo(
    () =>
      computeVisibleRange(
        scrollLeft,
        scrollableViewportWidth,
        cellWidth,
        Math.max(0, columns - frozenCols),
      ),
    [scrollLeft, scrollableViewportWidth, cellWidth, columns, frozenCols],
  )
  const [rowStart, rowEnd] = useMemo(
    () =>
      computeVisibleRange(
        scrollTop,
        scrollableViewportHeight,
        cellHeight,
        Math.max(0, rows - frozenRows),
      ),
    [scrollTop, scrollableViewportHeight, cellHeight, rows, frozenRows],
  )

  // Visible-cell column / row indices (absolute), excluding frozen.
  const visibleCols = useMemo(() => {
    const out: number[] = []
    for (let c = frozenCols + colStart; c <= frozenCols + colEnd; c += 1) {
      if (c >= columns) break
      out.push(c)
    }
    return out
  }, [colStart, colEnd, columns, frozenCols])

  const visibleRows = useMemo(() => {
    const out: number[] = []
    for (let r = frozenRows + rowStart; r <= frozenRows + rowEnd; r += 1) {
      if (r >= rows) break
      out.push(r)
    }
    return out
  }, [rowStart, rowEnd, rows, frozenRows])

  const frozenColIndices = useMemo(
    () => Array.from({ length: Math.min(frozenCols, columns) }, (_, i) => i),
    [frozenCols, columns],
  )
  const frozenRowIndices = useMemo(
    () => Array.from({ length: Math.min(frozenRows, rows) }, (_, i) => i),
    [frozenRows, rows],
  )

  const beginEdit = useCallback(
    (row: number, col: number) => {
      const ref = cellRef(row, col)
      const draft = formatCellValue(cells.get(ref))
      setEditing({ row, col, draft })
    },
    [cells],
  )

  const commitEdit = useCallback(() => {
    if (!editing) return
    const ref = cellRef(editing.row, editing.col)
    const trimmed = editing.draft
    let next: CellValue
    if (trimmed === '') {
      next = null
    } else if (/^-?\d+(\.\d+)?$/.test(trimmed)) {
      next = Number(trimmed)
    } else {
      next = trimmed
    }
    onCellChange(ref, next)
    setEditing(null)
  }, [editing, onCellChange])

  const cancelEdit = useCallback(() => {
    setEditing(null)
  }, [])

  const editorKey = editing && cellRef(editing.row, editing.col)
  useEffect(() => {
    if (editorKey) editInputRef.current?.focus()
  }, [editorKey])

  /** Converts a grid-local point into a cell. Frozen axes keep their viewport coordinates. */
  function cellAt({ x, y }: ElementDragPoint): { row: number; col: number } | undefined {
    if (x < gutterWidth || y < headerHeight || x >= viewportWidth || y >= viewportHeight) return
    const alongColumn = x - gutterWidth
    const alongRow = y - headerHeight
    const offset = currentOffset.current
    const col = Math.floor(
      (alongColumn + (alongColumn < frozenColsWidth ? 0 : offset.x)) / cellWidth,
    )
    const row = Math.floor((alongRow + (alongRow < frozenRowsHeight ? 0 : offset.y)) / cellHeight)
    return row < rows && col < columns ? { row, col } : undefined
  }

  /** Commits the editor if open and selects the cell or extends from the current anchor. */
  function selectCell(row: number, col: number, extend: boolean): SpreadsheetSelection {
    if (editing) commitEdit()
    const next = {
      r1: extend ? selection.r1 : row,
      c1: extend ? selection.c1 : col,
      r2: row,
      c2: col,
    }
    onSelectionChange(next)
    return next
  }

  /** Moves the active range endpoint when the contact reaches another visible cell. */
  function extendRange(point: ElementDragPoint): void {
    const previous = range.current
    if (!previous) return
    const cell = cellAt(point)
    if (!cell || (cell.row === previous.r2 && cell.col === previous.c2)) return
    const next = { ...previous, r2: cell.row, c2: cell.col }
    range.current = next
    onSelectionChange(next)
  }

  const handleCopy = useCallback(async () => {
    const tsv = serializeSelectionTsv(cells, selection)
    await copyTextWithFallback(tsv)
    return tsv
  }, [cells, selection])

  const handlePaste = useCallback(
    (text: string) => {
      const grid = parseClipboardTsv(text)
      if (grid.length === 0) return
      const n = normalizeSelection(selection)
      for (let r = 0; r < grid.length; r += 1) {
        const row = grid[r]
        for (let c = 0; c < row.length; c += 1) {
          const targetRow = n.r1 + r
          const targetCol = n.c1 + c
          if (targetRow >= rows || targetCol >= columns) continue
          const raw = row[c]
          let next: CellValue
          if (raw === '') next = null
          else if (/^-?\d+(\.\d+)?$/.test(raw)) next = Number(raw)
          else next = raw
          onCellChange(cellRef(targetRow, targetCol), next)
        }
      }
    },
    [columns, onCellChange, rows, selection],
  )

  const handleKeyDown = useCallback(
    (event: KitKeyboardEvent) => {
      const isMod = event.ctrlKey || event.metaKey
      if (editing) return
      if (isMod && event.key.toLowerCase() === 'c') {
        event.preventDefault()
        void handleCopy()
        return
      }
      if (isMod && event.key.toLowerCase() === 'v') {
        // Allow native paste event to populate clipboardData; intercept it instead.
        return
      }
      if (event.key === 'Enter' || event.key === 'F2') {
        event.preventDefault()
        beginEdit(selection.r1, selection.c1)
        return
      }
    },
    [beginEdit, editing, handleCopy, selection.c1, selection.r1],
  )

  const totalGridWidth = gutterWidth + columns * cellWidth
  const totalGridHeight = headerHeight + rows * cellHeight
  const totalScrollWidth = Math.max(0, columns - frozenCols) * cellWidth
  const totalScrollHeight = Math.max(0, rows - frozenRows) * cellHeight
  const clipColumnHeaders = frozenCols > 0 && scrollLeft > 0
  const clipRowHeaders = frozenRows > 0 && scrollTop > 0

  const containerStyle: WebStyle = {
    width: viewportWidth,
    height: viewportHeight,
    position: 'relative',
    overflow: 'hidden',
    outline: 'none',
  }

  // The scrollable region sits to the right of frozen-cols and below frozen-rows.
  const scrollRegionStyle: WebStyle = {
    position: 'absolute',
    left: gutterWidth + frozenColsWidth,
    top: headerHeight + frozenRowsHeight,
    width: scrollableViewportWidth,
    height: scrollableViewportHeight,
    overflow: 'auto',
  }

  const scrollSpacerStyle: WebStyle = {
    width: totalScrollWidth,
    height: totalScrollHeight,
    position: 'relative',
  }

  const renderCellContent = (row: number, col: number): ReactElement | string => {
    const ref = cellRef(row, col)
    const value = cells.get(ref)
    if (renderCell) return renderCell(value, ref)
    return formatCellValue(value)
  }

  /**
   * Render one cell `<div>` at an absolute position. Used for both
   * scrollable and frozen regions.
   */
  const renderCellBox = (row: number, col: number, leftPx: number, topPx: number): ReactElement => {
    const ref = cellRef(row, col)
    const isEditing = editing && editing.row === row && editing.col === col
    const inSel = isInSelection(selection, row, col)
    const isAnchor = selection.r1 === row && selection.c1 === col
    const style: WebStyle = {
      position: 'absolute',
      left: leftPx,
      top: topPx,
      width: cellWidth,
      height: cellHeight,
      boxSizing: 'border-box',
    }
    return (
      <Box
        as="div"
        key={ref}
        role="gridcell"
        data-mol-id={`spreadsheet-grid-cell-${ref}`}
        // Roving tabindex per the WAI-ARIA grid pattern: exactly one cell —
        // the selection anchor — is in the tab order; the rest stay
        // programmatically focusable. Key presses on a cell bubble to the
        // grid container's keyboard handling.
        tabIndex={isAnchor ? 0 : -1}
        aria-selected={inSel || undefined}
        className={cm.cn(
          cm.spreadsheetGridCellBorder,
          inSel ? cm.spreadsheetGridCellSelected : cm.surface,
          isAnchor ? cm.spreadsheetGridCellAnchor : '',
        )}
        webStyle={style}
        onMouseDown={
          isEditing
            ? undefined
            : (event) => {
                // Standalone mouse presses can identify a cell even without pointer geometry.
                if (event.target && !range.current) selectCell(row, col, event.shiftKey)
              }
        }
        onClick={
          isEditing
            ? undefined
            : (event) => {
                // The device responder emits a press after a stationary touch, with no DOM target.
                if (!event.target) selectCell(row, col, event.shiftKey)
              }
        }
        secondaryAction={
          isEditing
            ? undefined
            : {
                label: t(
                  'spreadsheetGrid.cellEditor',
                  { ref },
                  { defaultValue: 'Edit cell {{ref}}' },
                ),
                run: () => beginEdit(row, col),
              }
        }
      >
        {isEditing ? (
          <TextField
            as="input"
            ref={editInputRef}
            data-mol-id={`spreadsheet-grid-editor-${ref}`}
            className={cm.cn(cm.w('full'), cm.h('full'), cm.spreadsheetGridCellEditor)}
            value={editing.draft}
            onValueChange={(draft) => setEditing({ ...editing, draft })}
            selectTextOnFocus
            onBlur={commitEdit}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault()
                commitEdit()
              } else if (e.key === 'Escape') {
                e.preventDefault()
                cancelEdit()
              }
            }}
            aria-label={t(
              'spreadsheetGrid.cellEditor',
              { ref },
              {
                defaultValue: 'Edit cell {{ref}}',
              },
            )}
          />
        ) : (
          <Box
            as="div"
            className={cm.cn(
              cm.w('full'),
              cm.h('full'),
              cm.spreadsheetGridCellContent,
              cm.textSize('sm'),
            )}
          >
            {renderCellContent(row, col)}
          </Box>
        )}
      </Box>
    )
  }

  return (
    <Box
      as="div"
      data-mol-id={dataMolId ?? 'spreadsheet-grid'}
      role="grid"
      tabIndex={0}
      aria-rowcount={rows}
      aria-colcount={columns}
      aria-label={t('spreadsheetGrid.label', undefined, { defaultValue: 'Spreadsheet' })}
      className={cm.cn(cm.spreadsheetGridRoot, cm.spreadsheetGridRootBorder, className)}
      webStyle={containerStyle}
      onKeyDown={handleKeyDown}
      onPasteText={handlePaste}
      drag={{
        touchStart: 'longPress',
        onStart: (point) => {
          const cell = cellAt(point)
          range.current = cell ? selectCell(cell.row, cell.col, point.shiftKey) : null
        },
        onMove: extendRange,
        onEnd: (point) => {
          extendRange(point)
          range.current = null
        },
        onCancel: () => {
          range.current = null
        },
      }}
    >
      {/* Top-left corner (gutter × header). */}
      <Box
        as="div"
        aria-hidden="true"
        className={cm.spreadsheetGridCorner}
        webStyle={{
          position: 'absolute',
          left: 0,
          top: 0,
          width: gutterWidth,
          height: headerHeight,
        }}
      />

      {/* Column-letter header (frozen + scrollable). */}
      <Box
        as="div"
        role="row"
        aria-rowindex={1}
        className={cm.spreadsheetGridLane}
        webStyle={{
          position: 'absolute',
          left: gutterWidth,
          top: 0,
          width: viewportWidth - gutterWidth,
          height: headerHeight,
          overflow: 'hidden',
        }}
      >
        {/* Frozen column letters. */}
        {frozenColIndices.map((col) => (
          <Box
            as="div"
            key={`hdr-frozen-${col}`}
            role="columnheader"
            aria-colindex={col + 1}
            className={cm.cn(
              cm.spreadsheetGridHeaderCell,
              cm.textCenter,
              cm.textSize('xs'),
              cm.fontWeight('semibold'),
            )}
            webStyle={{
              position: 'absolute',
              left: col * cellWidth,
              top: 0,
              width: cellWidth,
              height: headerHeight,
              lineHeight: `${headerHeight}px`,
            }}
          >
            {columnLetter(col)}
          </Box>
        ))}
        {/* Scrolling column letters. */}
        <Box
          as="div"
          webStyle={{
            position: 'absolute',
            left: clipColumnHeaders ? frozenColsWidth : frozenColsWidth - scrollLeft,
            top: 0,
            width: clipColumnHeaders ? scrollableViewportWidth : totalScrollWidth,
            height: headerHeight,
            overflow: clipColumnHeaders ? 'hidden' : undefined,
          }}
        >
          {visibleCols.map((col) => (
            <Box
              as="div"
              key={`hdr-${col}`}
              role="columnheader"
              aria-colindex={col + 1}
              className={cm.cn(
                cm.spreadsheetGridHeaderCell,
                cm.textCenter,
                cm.textSize('xs'),
                cm.fontWeight('semibold'),
              )}
              webStyle={{
                position: 'absolute',
                left: (col - frozenCols) * cellWidth - (clipColumnHeaders ? scrollLeft : 0),
                top: 0,
                width: cellWidth,
                height: headerHeight,
                lineHeight: `${headerHeight}px`,
              }}
            >
              {columnLetter(col)}
            </Box>
          ))}
        </Box>
      </Box>

      {/* Row-number gutter (frozen + scrollable). */}
      <Box
        as="div"
        aria-hidden="true"
        className={cm.spreadsheetGridLane}
        webStyle={{
          position: 'absolute',
          left: 0,
          top: headerHeight,
          width: gutterWidth,
          height: viewportHeight - headerHeight,
          overflow: 'hidden',
        }}
      >
        {frozenRowIndices.map((row) => (
          <Box
            as="div"
            key={`gutter-frozen-${row}`}
            className={cm.cn(
              cm.spreadsheetGridHeaderCell,
              cm.textCenter,
              cm.textSize('xs'),
              cm.fontWeight('semibold'),
            )}
            webStyle={{
              position: 'absolute',
              left: 0,
              top: row * cellHeight,
              width: gutterWidth,
              height: cellHeight,
              lineHeight: `${cellHeight}px`,
            }}
          >
            {row + 1}
          </Box>
        ))}
        <Box
          as="div"
          webStyle={{
            position: 'absolute',
            left: 0,
            top: clipRowHeaders ? frozenRowsHeight : frozenRowsHeight - scrollTop,
            width: gutterWidth,
            height: clipRowHeaders ? scrollableViewportHeight : totalScrollHeight,
            overflow: clipRowHeaders ? 'hidden' : undefined,
          }}
        >
          {visibleRows.map((row) => (
            <Box
              as="div"
              key={`gutter-${row}`}
              className={cm.cn(
                cm.spreadsheetGridHeaderCell,
                cm.textCenter,
                cm.textSize('xs'),
                cm.fontWeight('semibold'),
              )}
              webStyle={{
                position: 'absolute',
                left: 0,
                top: (row - frozenRows) * cellHeight - (clipRowHeaders ? scrollTop : 0),
                width: gutterWidth,
                height: cellHeight,
                lineHeight: `${cellHeight}px`,
              }}
            >
              {row + 1}
            </Box>
          ))}
        </Box>
      </Box>

      {/* Frozen-rows × scrolling-cols region. */}
      {frozenRows > 0 && (
        <Box
          as="div"
          webStyle={{
            position: 'absolute',
            left: gutterWidth + frozenColsWidth,
            top: headerHeight,
            width: scrollableViewportWidth,
            height: frozenRowsHeight,
            overflow: 'hidden',
          }}
        >
          <Box
            as="div"
            webStyle={{
              position: 'absolute',
              left: -scrollLeft,
              top: 0,
              width: totalScrollWidth,
              height: frozenRowsHeight,
            }}
          >
            {frozenRowIndices.map((row) =>
              visibleCols.map((col) =>
                renderCellBox(row, col, (col - frozenCols) * cellWidth, row * cellHeight),
              ),
            )}
          </Box>
        </Box>
      )}

      {/* Frozen-cols × scrolling-rows region. */}
      {frozenCols > 0 && (
        <Box
          as="div"
          webStyle={{
            position: 'absolute',
            left: gutterWidth,
            top: headerHeight + frozenRowsHeight,
            width: frozenColsWidth,
            height: scrollableViewportHeight,
            overflow: 'hidden',
          }}
        >
          <Box
            as="div"
            webStyle={{
              position: 'absolute',
              left: 0,
              top: -scrollTop,
              width: frozenColsWidth,
              height: totalScrollHeight,
            }}
          >
            {frozenColIndices.map((col) =>
              visibleRows.map((row) =>
                renderCellBox(row, col, col * cellWidth, (row - frozenRows) * cellHeight),
              ),
            )}
          </Box>
        </Box>
      )}

      {/* Frozen-rows × frozen-cols corner. */}
      {frozenRows > 0 && frozenCols > 0 && (
        <Box
          as="div"
          webStyle={{
            position: 'absolute',
            left: gutterWidth,
            top: headerHeight,
            width: frozenColsWidth,
            height: frozenRowsHeight,
            overflow: 'hidden',
          }}
        >
          {frozenRowIndices.map((row) =>
            frozenColIndices.map((col) =>
              renderCellBox(row, col, col * cellWidth, row * cellHeight),
            ),
          )}
        </Box>
      )}

      {/* Main scrollable region. */}
      <ScrollArea
        as="div"
        data-mol-id="spreadsheet-grid-scroll"
        direction="both"
        webStyle={scrollRegionStyle}
        onScroll={(next) => {
          currentOffset.current = next
          setOffset(next)
        }}
      >
        <Box as="div" webStyle={scrollSpacerStyle}>
          {visibleRows.map((row) =>
            visibleCols.map((col) =>
              renderCellBox(
                row,
                col,
                (col - frozenCols) * cellWidth,
                (row - frozenRows) * cellHeight,
              ),
            ),
          )}
        </Box>
      </ScrollArea>

      {/* Hidden total-size hint for accessibility tooling. */}
      <Text
        as="span"
        className={cm.cn(cm.displayBlock)}
        webStyle={{ position: 'absolute', left: -10000, top: -10000 }}
        aria-hidden="true"
      >
        {totalGridWidth}×{totalGridHeight}
      </Text>
      {children}
    </Box>
  )
}
