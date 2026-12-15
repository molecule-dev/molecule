/**
 * TableFooter component (React parity).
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
 * TableFooter component.
 *
 * Footer bar rendered below a table — the Angular counterpart of
 * `@molecule/app-data-table-ui-react`'s `TableFooter`: the same props (React
 * names), the same ClassMap tokens, and the same DOM for the same input. The
 * host IS the outer `<div>` (`div[mol-table-footer]`), matching React's root
 * exactly. `left` and `right` are `[slot=…]` content, `TemplateRef`s, or text;
 * default content (`<ng-content>`) composes freely inside the bar.
 */
@Component({
  selector: 'div[mol-table-footer]',
  standalone: true,
  hostDirectives: [MolPlacement],
  imports: [NgTemplateOutlet],
  inputs: ['left', 'right', 'className'],
  host: { '[class]': 'classes()' },
  template: `<div #leftEl>
      <ng-content select="[slot=left]"></ng-content>
      @if (leftTemplate(); as tpl) {
        <ng-container [ngTemplateOutlet]="tpl" />
      }
      {{ leftText() }}
    </div>
    <div #rightEl>
      <ng-content select="[slot=right]"></ng-content>
      @if (rightTemplate(); as tpl) {
        <ng-container [ngTemplateOutlet]="tpl" />
      }
      {{ rightText() }}
    </div>
    <span #childrenSlot><ng-content></ng-content></span>`,
})
export class TableFooter {
  /** Left slot — typically a summary line (a `TemplateRef` or `[slot=left]` content). */
  left?: unknown
  /** Right slot — typically a pagination bar (a `TemplateRef` or `[slot=right]` content). */
  right?: unknown
  /** Extra classes. */
  className?: string

  /** The left legacy container. */
  @ViewChild('leftEl') private leftEl?: ElementRef<HTMLDivElement>
  /** The right legacy container. */
  @ViewChild('rightEl') private rightEl?: ElementRef<HTMLDivElement>
  /** Default children capture wrapper (moved bare into the host). */
  @ViewChild('childrenSlot') private childrenSlot?: ElementRef<HTMLSpanElement>

  constructor() {
    usePlacement((hasContent) => this.syncRegions(hasContent))
  }

  /**
   * Keeps legacy left/right divs when legacy slots exist or no default
   * children are supplied, and renders default children bare in the bar.
   *
   * @param hasContent - Reads whether a slot has content.
   */
  private syncRegions(hasContent: SlotReader): void {
    const left = this.leftEl?.nativeElement
    const right = this.rightEl?.nativeElement
    const childrenSpan = this.childrenSlot?.nativeElement
    const hasChildren = childrenSpan ? hasContent(childrenSpan) : false
    const hasLegacy =
      rendersNode(this.left) ||
      rendersNode(this.right) ||
      (left ? hasContent(left) : false) ||
      (right ? hasContent(right) : false)
    const showLegacy = hasLegacy || !hasChildren
    if (left) setElementPresent(left, showLegacy)
    if (right) setElementPresent(right, showLegacy)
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
   * The bar's class list (`flex between/center, gap sm, wrap` + `pt-3` + the
   * caller's classes).
   * @returns The class string.
   */
  classes(): string {
    return this.cm().cn(
      this.cm().flex({ justify: 'between', align: 'center', gap: 'sm', wrap: 'wrap' }),
      this.cm().sp('pt', 3),
      this.className,
    )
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
}
