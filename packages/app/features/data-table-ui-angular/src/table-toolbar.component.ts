/**
 * TableToolbar component (React parity).
 *
 * @module
 */

import { NgTemplateOutlet } from '@angular/common'
import { Component, type ElementRef, type TemplateRef, ViewChild } from '@angular/core'

import {
  MolPlacement,
  placeContent,
  placeContentBefore,
  rendersNode,
  setElementPresent,
  type SlotReader,
  usePlacement,
} from '@molecule/app-angular'
import type { UIClassMap } from '@molecule/app-ui'
import { getClassMap } from '@molecule/app-ui'

import { templateOf, textOf } from './slot-dom.js'

/**
 * TableToolbar component.
 *
 * Table top-chrome row with left/right slots and an optional bottom sub-row for
 * active filter chips or tabs — the Angular counterpart of
 * `@molecule/app-data-table-ui-react`'s `TableToolbar`: the same props (React
 * names), the same ClassMap tokens, and the same DOM for the same input. The
 * host IS the outer stack `<div>` (`div[mol-table-toolbar]`), matching React's
 * root exactly. `left`, `right` and `below` are `[slot=…]` content,
 * `TemplateRef`s, or text; default content (`<ng-content>`) composes freely.
 */
@Component({
  selector: 'div[mol-table-toolbar]',
  standalone: true,
  hostDirectives: [MolPlacement],
  imports: [NgTemplateOutlet],
  inputs: ['left', 'right', 'below', 'className'],
  host: { '[class]': 'classes()' },
  template: `<div #rowEl [class]="rowClasses()">
      <div #leftEl [class]="sectionClasses()">
        <ng-content select="[slot=left]"></ng-content>
        @if (leftTemplate(); as tpl) {
          <ng-container [ngTemplateOutlet]="tpl" />
        }
        {{ leftText() }}
      </div>
      <div #rightEl [class]="sectionClasses()">
        <ng-content select="[slot=right]"></ng-content>
        @if (rightTemplate(); as tpl) {
          <ng-container [ngTemplateOutlet]="tpl" />
        }
        {{ rightText() }}
      </div>
    </div>
    <ng-content select="[slot=below]"></ng-content>
    @if (belowTemplate(); as tpl) {
      <ng-container [ngTemplateOutlet]="tpl" />
    }
    {{ belowText() }}<span #childrenSlot><ng-content></ng-content></span>`,
})
export class TableToolbar {
  /** Left-aligned content (a `TemplateRef` or `[slot=left]` content). */
  left?: unknown
  /** Right-aligned actions (a `TemplateRef` or `[slot=right]` content). */
  right?: unknown
  /** Optional filter sub-row (a `TemplateRef` or `[slot=below]` content). */
  below?: unknown
  /** Extra classes. */
  className?: string

  /** The legacy left/right top row. */
  @ViewChild('rowEl') private rowEl?: ElementRef<HTMLDivElement>
  /** The left legacy group. */
  @ViewChild('leftEl') private leftEl?: ElementRef<HTMLDivElement>
  /** The right legacy group. */
  @ViewChild('rightEl') private rightEl?: ElementRef<HTMLDivElement>
  /** Default children capture wrapper (moved bare into the host). */
  @ViewChild('childrenSlot') private childrenSlot?: ElementRef<HTMLSpanElement>

  constructor() {
    usePlacement((hasContent) => this.syncRegions(hasContent))
  }

  /**
   * Keeps the legacy left/right row when legacy slots exist or no default
   * children are supplied, and renders default children bare in the toolbar.
   *
   * @param hasContent - Reads whether a slot has content.
   */
  private syncRegions(hasContent: SlotReader): void {
    const row = this.rowEl?.nativeElement
    const left = this.leftEl?.nativeElement
    const right = this.rightEl?.nativeElement
    const childrenSpan = this.childrenSlot?.nativeElement
    const hasChildren = childrenSpan ? hasContent(childrenSpan) : false
    const hasLegacy =
      rendersNode(this.left) ||
      rendersNode(this.right) ||
      (left ? hasContent(left) : false) ||
      (right ? hasContent(right) : false)
    if (row) setElementPresent(row, hasLegacy || !hasChildren)
    if (childrenSpan) {
      if (hasChildren) placeContentBefore(childrenSpan, childrenSpan)
      else placeContent(childrenSpan, null)
      setElementPresent(childrenSpan, false)
    }
  }

  /**
   * The current class map.
   * @returns The UIClassMap.
   */
  cm(): UIClassMap {
    return getClassMap()
  }

  /**
   * The toolbar's class list (`stack(2)` + the caller's classes).
   * @returns The class string.
   */
  classes(): string {
    return this.cm().cn(this.cm().stack(2), this.className)
  }

  /**
   * The left/right row's class list (`flex between/center, gap sm, wrap`).
   * @returns The class string.
   */
  rowClasses(): string {
    return this.cm().flex({ justify: 'between', align: 'center', gap: 'sm', wrap: 'wrap' })
  }

  /**
   * One left/right section's class list (`flex center, gap sm`).
   * @returns The class string.
   */
  sectionClasses(): string {
    return this.cm().flex({ align: 'center', gap: 'sm' })
  }

  /**
   * The left slot's text (React's `{left}` for text).
   * @returns The text, or `''` for a node slot.
   */
  leftText(): string {
    return typeof this.left === 'string' || typeof this.left === 'number' ? textOf(this.left) : ''
  }

  /**
   * The left slot's template, when the caller passed a node.
   * @returns The template, or null.
   */
  leftTemplate(): TemplateRef<unknown> | null {
    return templateOf(this.left)
  }

  /**
   * The right slot's text (React's `{right}` for text).
   * @returns The text, or `''` for a node slot.
   */
  rightText(): string {
    return typeof this.right === 'string' || typeof this.right === 'number'
      ? textOf(this.right)
      : ''
  }

  /**
   * The right slot's template, when the caller passed a node.
   * @returns The template, or null.
   */
  rightTemplate(): TemplateRef<unknown> | null {
    return templateOf(this.right)
  }

  /**
   * The filter row's text (React's `{below}` for text).
   * @returns The text, or `''` for a node row.
   */
  belowText(): string {
    return typeof this.below === 'string' || typeof this.below === 'number'
      ? textOf(this.below)
      : ''
  }

  /**
   * The filter row's template, when the caller passed a node.
   * @returns The template, or null.
   */
  belowTemplate(): TemplateRef<unknown> | null {
    return templateOf(this.below)
  }
}

/**
 * Horizontal top-bar row for a composed {@link TableToolbar}.
 */
@Component({
  selector: 'div[mol-table-toolbar-row]',
  standalone: true,
  inputs: ['className', 'dataMolId'],
  host: {
    '[class]': 'classes()',
    '[attr.data-mol-id]': 'dataMolId ?? null',
  },
  template: `<ng-content></ng-content>`,
})
export class TableToolbarRow {
  /** Extra classes on the row container. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string

  /**
   * Computes the row class list.
   * @returns The class string.
   */
  classes(): string {
    const cm = getClassMap()
    return cm.cn(
      cm.flex({ justify: 'between', align: 'center', gap: 'sm', wrap: 'wrap' }),
      this.className,
    )
  }
}

/**
 * Inline group of controls for a composed {@link TableToolbar}.
 */
@Component({
  selector: 'div[mol-table-toolbar-group]',
  standalone: true,
  inputs: ['className', 'dataMolId'],
  host: {
    '[class]': 'classes()',
    '[attr.data-mol-id]': 'dataMolId ?? null',
  },
  template: `<ng-content></ng-content>`,
})
export class TableToolbarGroup {
  /** Extra classes on the group container. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string

  /**
   * Computes the group class list.
   * @returns The class string.
   */
  classes(): string {
    const cm = getClassMap()
    return cm.cn(cm.flex({ align: 'center', gap: 'sm' }), this.className)
  }
}
