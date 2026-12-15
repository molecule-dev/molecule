/**
 * Table component (React parity).
 *
 * @module
 */

import {
  type AfterViewChecked,
  type AfterViewInit,
  Component,
  ElementRef,
  inject,
  signal,
  TemplateRef,
  ViewChild,
} from '@angular/core'

import {
  MolPlacement,
  placeContent,
  setElementPresent,
  type SlotReader,
  usePlacement,
  useTranslation,
} from '@molecule/app-angular'
import type { Size, TableColumn, UIClassMap } from '@molecule/app-ui'
import { getClassMap } from '@molecule/app-ui'

import type { HasElement } from '../utilities/element.js'
import { nodeText } from '../utilities/node-value.js'
import type { ResolvedIcon } from '../utilities/render-icon.js'
import { MolIconSvg, resolveIcon } from '../utilities/render-icon.js'
import {
  adoptHostDataMolId,
  moveRestAttributes,
  reapplyRestAttributes,
} from '../utilities/rest-attrs.js'
import { styleText } from '../utilities/style.js'
import { Spinner } from './spinner.component.js'
import { MolTemplateOutlet } from './template-outlet.directive.js'

/** A table column accepts either a cell template or the shared render callback. */
export interface AngularTableColumn extends Omit<TableColumn<Record<string, unknown>>, 'render'> {
  /** Renders the value, row and row index. */
  render?: TableColumn<Record<string, unknown>>['render'] | TemplateRef<unknown>
}

/**
 * Table component.
 *
 * The host is the wrapper `<div>` (`div[mol-table]`), exactly React's root;
 * the `<table>` carries the className/style/testId/rest. Column render
 * functions are templates (with `a0`–`a2` = the render function's arguments)
 * or plain functions returning text.
 */
@Component({
  selector: 'div[mol-table]',
  standalone: true,
  hostDirectives: [MolPlacement],
  imports: [MolIconSvg, MolTemplateOutlet, Spinner],
  inputs: [
    'children',
    'data',
    'columns',
    'rowKey',
    'bordered',
    'striped',
    'hoverable',
    'size',
    'emptyContent',
    'loading',
    'sort',
    'onSort',
    'onRowClick',
    'className',
    'style',
    'testId',
    'automationId',
    'dataMolId: data-mol-id',
    'id',
    'title',
  ],
  host: {
    // `id` and `title` are bound onto the inner <table>, where React spreads them; Angular would also
    // keep a static `id="…"`/`title="…"` on this wrapper, giving two elements the same id.
    '[attr.id]': 'null',
    '[attr.title]': 'null',
    '[class]': 'cm().tableWrapper',
  },
  template: `<span #emptySlot><ng-content select="[slot=emptyContent]"></ng-content></span>
    @if (loading) {
      <div [class]="cm().tableLoadingOverlay"><div mol-spinner [size]="'lg'"></div></div>
    }
    <table
      #tableEl
      [class]="tableClasses()"
      [style]="tableStyle()"
      [attr.data-testid]="testId"
      [attr.data-mol-id]="molId()"
      [attr.id]="id"
      [attr.title]="title"
    >
      <thead [class]="cm().tableHeader">
        <tr [class]="cm().tableRow">
          @for (column of columns; track column.key) {
            <th
              [class]="headClasses(column)"
              [style]="columnStyle(column)"
              (click)="handleSort(column)"
              [attr.aria-sort]="ariaSort(column)"
            >
              <div [class]="cm().tableSortWrapper">
                @if (asTemplate(column.header); as headerTpl) {
                  <ng-container [molTemplateOutlet]="headerTpl"></ng-container>
                } @else {
                  {{ nodeText(column.header) }}
                }
                @if (column.sortable && sort?.key === column.key) {
                  <span [class]="cm().tableSortIcon"><svg mol-icon [data]="sortIcon()" /></span>
                }
              </div>
            </th>
          }
        </tr>
      </thead>
      <tbody [class]="cm().tableBody">
        @if (data.length === 0) {
          <tr>
            <td [attr.colspan]="columns.length" [class]="cm().tableEmptyCell" #emptyCell>
              @if (!hasEmpty()) {
                {{ emptyText() }}
              }
            </td>
          </tr>
        } @else {
          @for (row of data; track rowKeyOf(row, $index); let rowIdx = $index) {
            <tr [class]="rowClasses($index)" (click)="handleRowClick(row, $index)">
              @for (column of columns; track column.key) {
                <td [class]="cellClasses(column)">
                  @if (column.render) {
                    @if (asTemplate(column.render); as cellTpl) {
                      <ng-container
                        [molTemplateOutlet]="cellTpl"
                        [molTemplateOutletContext]="cellContext(row, column, rowIdx)"
                      ></ng-container>
                    } @else {
                      {{ renderText(row, column, rowIdx) }}
                    }
                  } @else {
                    {{ cellText(row, column) }}
                  }
                </td>
              }
            </tr>
          }
        }
      </tbody>
    </table>
    <ng-content>
      @if (children != null) {
        <ng-container [molTemplateOutlet]="asTemplate(children)"></ng-container
        >{{ nodeText(children) }}
      }
    </ng-content>`,
})
export class Table implements AfterViewInit, AfterViewChecked, HasElement<HTMLTableElement> {
  /** Content supplied as an input when the consumer projects no children. */
  children?: unknown
  /** The rows. */
  data: Record<string, unknown>[] = []
  /** The columns. */
  columns: AngularTableColumn[] = []
  /** Row key: a field name or a function. */
  rowKey?: string | ((row: Record<string, unknown>) => string | number)
  /** Renders cell borders. */
  bordered?: boolean
  /** Stripes alternate rows. */
  striped?: boolean
  /** Highlights rows on hover (default true). */
  hoverable = true
  /** Accepted for prop parity; the table has no size variants. */
  size?: Size
  /** Content shown when there are no rows (node-valued prop). */
  emptyContent?: unknown
  /** Shows the loading overlay. */
  loading?: boolean
  /** The current sort. */
  sort?: { key: string; direction: 'asc' | 'desc' }
  /** Called with the column key and the next direction (React's `onSort`). */
  onSort?: (key: string, direction: 'asc' | 'desc') => void
  /** Called with the row and index when a row is clicked (React's `onRowClick`). */
  onRowClick?: (row: Record<string, unknown>, index: number) => void
  /** Extra classes for the table. */
  className?: string
  /** Inline style object for the table (React camelCase). */
  style?: Record<string, unknown>
  /** `data-testid` for the table. */
  testId?: string
  /** `data-mol-id` automation id (React's `automationId`). */
  automationId?: string
  /** A `data-mol-id` given as a plain rest attribute (React's `rootProps` precedence). */
  dataMolId?: string
  /** The table's `id` attribute (React's rest spread). */
  id?: string
  /** The table's `title` attribute (React's rest spread). */
  title?: string

  /** The empty-state slot capture point. */
  @ViewChild('emptySlot') emptySlot?: ElementRef<HTMLSpanElement>
  /** The empty-state cell. */
  @ViewChild('emptyCell') emptyCell?: ElementRef<HTMLTableCellElement>
  /** The `<table>` view query; also feeds the caller's ref element. */
  @ViewChild('tableEl')
  set tableElQuery(ref: ElementRef<HTMLTableElement> | undefined) {
    this.inner.set(ref?.nativeElement ?? null)
  }

  private readonly inner = signal<HTMLTableElement | null>(null)
  /** The element a caller's ref receives: the `<table>`, not its scroll wrapper. */
  readonly element = this.inner.asReadonly()

  /** Whether the projected empty content is present (set by the placement function). */
  readonly hasEmpty = signal(false)

  private readonly host: ElementRef<HTMLElement> = inject(ElementRef)

  /** Reconciles the empty state and adopts its projected content. */
  constructor() {
    usePlacement((hasContent) => this.reconcile(hasContent))
  }

  /**
   * Reactive translation, read in the injection context. Its `t` reads the
   * locale, so the view re-renders the text on a locale switch (the static `t`
   * does not).
   */
  private readonly i18n = useTranslation()

  /** The `data-mol-id` a caller bound on the host (React spreads it onto the table). */
  private externalMolId: string | undefined

  /**
   * The current class map.
   * @returns The UIClassMap.
   */
  cm(): UIClassMap {
    return getClassMap()
  }

  /**
   * The table class list.
   * @returns The class string.
   */
  tableClasses(): string {
    return this.cm().cn(this.cm().table, this.bordered && this.cm().tableBordered, this.className)
  }

  /**
   * Serializes the table's inline style.
   * @returns The style attribute text.
   */
  tableStyle(): string | null {
    return styleText(this.style)
  }

  /**
   * The `data-mol-id` value (`automationId` wins over a rest `data-mol-id`).
   * @returns The attribute value.
   */
  molId(): string | undefined {
    return this.automationId ?? this.dataMolId ?? this.externalMolId
  }

  /**
   * The `<th>` class list.
   * @param column - The column.
   * @returns The class string.
   */
  headClasses(column: AngularTableColumn): string {
    return this.cm().cn(
      this.cm().tableHead,
      column.align === 'center' && this.cm().textCenter,
      column.align === 'right' && this.cm().textRight,
      column.sortable && this.cm().tableHeadSortable,
    )
  }

  /**
   * The `<th>` inline style (the column width).
   * @param column - The column.
   * @returns The style attribute text.
   */
  columnStyle(column: AngularTableColumn): string | null {
    return styleText({ width: column.width })
  }

  /**
   * The `<td>` class list.
   * @param column - The column.
   * @returns The class string.
   */
  cellClasses(column: AngularTableColumn): string {
    return this.cm().cn(
      this.cm().tableCell,
      column.align === 'center' && this.cm().textCenter,
      column.align === 'right' && this.cm().textRight,
    )
  }

  /**
   * The row class list.
   * @param index - The row index.
   * @returns The class string.
   */
  rowClasses(index: number): string {
    return this.cm().cn(
      this.cm().tableRow,
      this.striped && index % 2 === 1 && this.cm().tableRowStriped,
      this.hoverable && this.cm().tableRowHoverable,
      !!this.onRowClick && this.cm().tableRowClickable,
    )
  }

  /**
   * The `aria-sort` value for a column.
   * @param column - The column.
   * @returns The attribute value, or null.
   */
  ariaSort(column: AngularTableColumn): string | null {
    if (!column.sortable) return null
    if (this.sort?.key !== column.key) return 'none'
    return this.sort.direction === 'asc' ? 'ascending' : 'descending'
  }

  /**
   * The active sort glyph.
   * @returns The resolved icon.
   */
  sortIcon(): ResolvedIcon {
    return resolveIcon(
      this.sort?.direction === 'asc' ? 'chevron-up' : 'chevron-down',
      this.cm().iconSm,
    )
  }

  /**
   * The default empty-state text.
   * @returns The localized text.
   */
  emptyText(): string {
    return this.i18n.t('ui.table.empty', undefined, { defaultValue: 'No data available' })
  }

  /**
   * A plain-string node value's text.
   * @param value - The prop value.
   * @returns The text, or empty.
   */
  nodeText(value: unknown): string {
    return nodeText(value)
  }

  /**
   * Narrows a node-valued prop to a TemplateRef.
   * @param value - The prop value.
   * @returns The template, or null.
   */
  asTemplate(value: unknown): TemplateRef<unknown> | null {
    return value instanceof TemplateRef ? value : null
  }

  /**
   * The stable key for a row (React's `getRowKey`). It reads the row it is given,
   * never `data[index]`: Angular also tracks the rows it already rendered by their
   * old index, and `data` is then the new array.
   * @param row - The row.
   * @param index - The row's index (the key when there is no `rowKey`).
   * @returns The key.
   */
  rowKeyOf(row: Record<string, unknown>, index: number): string | number {
    if (typeof this.rowKey === 'function') return this.rowKey(row)
    const key = this.rowKey ? row[this.rowKey] : undefined
    return typeof key === 'string' || typeof key === 'number' ? key : index
  }

  /**
   * The context a cell render template receives (the render function's
   * arguments: value, row, index).
   * @param row - The row.
   * @param column - The column.
   * @param index - The row index.
   * @returns The template context.
   */
  cellContext(
    row: Record<string, unknown>,
    column: AngularTableColumn,
    index: number,
  ): Record<string, unknown> {
    const value = row[column.key]
    return { $implicit: value, a0: value, a1: row, a2: index }
  }

  /**
   * A cell render function's text result (a `format` render returns a string).
   * @param row - The row.
   * @param column - The column.
   * @param index - The row index.
   * @returns The rendered text.
   */
  renderText(row: Record<string, unknown>, column: AngularTableColumn, index: number): string {
    const render = column.render
    if (typeof render !== 'function') return ''
    return this.nodeText(render(row[column.key], row, index))
  }

  /**
   * A plain cell's text.
   * @param row - The row.
   * @param column - The column.
   * @returns The cell text.
   */
  cellText(row: Record<string, unknown>, column: AngularTableColumn): string {
    const value = row[column.key]
    return value === undefined || value === null ? '' : String(value)
  }

  /**
   * Sorts by a column (React's `handleSort`).
   * @param column - The clicked column.
   */
  handleSort(column: AngularTableColumn): void {
    if (!column.sortable || !this.onSort) return
    const key = column.key
    const currentDirection = this.sort?.key === key ? this.sort.direction : undefined
    this.onSort(key, currentDirection === 'asc' ? 'desc' : 'asc')
  }

  /**
   * Calls the row-click callback (React's `onRowClick`).
   * @param row - The clicked row.
   * @param index - The row index.
   */
  handleRowClick(row: Record<string, unknown>, index: number): void {
    this.onRowClick?.(row, index)
  }

  /**
   * Adopts the projected empty content into the empty cell, and moves the
   * host's rest attributes (`aria-*`, `data-*`, `id`, …) onto the `<table>`,
   * where React spreads them.
   */
  ngAfterViewInit(): void {
    adoptHostDataMolId(
      this.host.nativeElement,
      this.inner(),
      (id) => {
        this.externalMolId = id
      },
      () => this.molId(),
    )
    moveRestAttributes(this.host.nativeElement, this.inner())
  }

  /**
   * Puts a `data-mol-id` bound on the host onto the table in the pass that bound it (the host
   * attribute is written after this component's `ngDoCheck`), and moves a rest attribute the
   * caller re-bound since view init onto the table too.
   */
  ngAfterViewChecked(): void {
    adoptHostDataMolId(
      this.host.nativeElement,
      this.inner(),
      (id) => {
        this.externalMolId = id
      },
      () => this.molId(),
    )
    reapplyRestAttributes(this.host.nativeElement, this.inner())
  }

  /**
   * Puts a `data-mol-id` bound on the host onto the table in the pass that bound it.
   */
  ngDoCheck(): void {
    adoptHostDataMolId(
      this.host.nativeElement,
      this.inner(),
      (id) => {
        this.externalMolId = id
      },
      () => this.molId(),
    )
  }

  /**
   * Reads whether the empty state renders and adopts its projected content.
   *
   * @param hasContent - Reads whether a slot has content.
   */
  private reconcile(hasContent: SlotReader): void {
    const slot = this.emptySlot?.nativeElement
    this.hasEmpty.set(hasContent(slot))
    setElementPresent(slot, false)
    this.placeEmptyContent()
  }

  /**
   * Renders the projected empty content inside the empty cell, wherever the
   * cell now is (it is re-created when the data length changes).
   */
  private placeEmptyContent(): void {
    const cell = this.emptyCell?.nativeElement
    if (!cell || !this.hasEmpty()) return
    placeContent(this.emptySlot?.nativeElement, cell)
  }
}
