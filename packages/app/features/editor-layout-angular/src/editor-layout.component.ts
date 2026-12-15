/**
 * EditorLayout component (React parity).
 *
 * @module
 */

import { Component, ElementRef, inject, ViewChild } from '@angular/core'

import {
  MolPlacement,
  placeContent,
  setElementPresent,
  type SlotReader,
  usePlacement,
} from '@molecule/app-angular'
import type { UIClassMap } from '@molecule/app-ui'
import { getClassMap } from '@molecule/app-ui'

/**
 * Sticky top-bar region for composing an {@link EditorLayout}.
 */
@Component({
  selector: 'div[mol-editor-layout-top-bar]',
  standalone: true,
  imports: [],
  inputs: ['className', 'dataMolId'],
  host: {
    '[class]': 'classes()',
    '[attr.data-mol-id]': 'dataMolId ?? null',
    '[style.position]': "'sticky'",
    '[style.top]': "'0px'",
    '[style.z-index]': "'10'",
  },
  template: `<ng-content></ng-content>`,
})
export class EditorLayoutTopBar {
  /** Extra classes. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string

  /**
   * Computes the merged class list.
   * @returns The class string or null when unset.
   */
  classes(): string | null {
    return this.className ? getClassMap().cn(this.className) : null
  }
}

/**
 * Flex row body container for composing an {@link EditorLayout}'s canvas and side panel.
 */
@Component({
  selector: 'div[mol-editor-layout-body]',
  standalone: true,
  imports: [],
  inputs: ['className', 'dataMolId'],
  host: {
    '[class]': 'classes()',
    '[attr.data-mol-id]': 'dataMolId ?? null',
  },
  template: `<ng-content></ng-content>`,
})
export class EditorLayoutBody {
  /** Extra classes. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string

  /**
   * Computes the body row class list.
   * @returns The class string.
   */
  classes(): string {
    const cm = getClassMap()
    return cm.cn(cm.flex({ align: 'stretch' }), cm.flex1, this.className)
  }
}

/**
 * Main editing canvas region (`<main>`) for composing an {@link EditorLayout}.
 */
@Component({
  selector: 'main[mol-editor-layout-canvas]',
  standalone: true,
  imports: [],
  inputs: ['className', 'dataMolId'],
  host: {
    '[class]': 'classes()',
    '[attr.data-mol-id]': 'dataMolId ?? null',
  },
  template: `<ng-content></ng-content>`,
})
export class EditorLayoutCanvas {
  /** Extra classes. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string

  /**
   * Computes the canvas class list.
   * @returns The class string.
   */
  classes(): string {
    const cm = getClassMap()
    return cm.cn(cm.flex1, this.className)
  }
}

/**
 * Collapsible side-panel region (`<aside>`) for composing an {@link EditorLayout}.
 */
@Component({
  selector: 'aside[mol-editor-layout-side-panel]',
  standalone: true,
  imports: [],
  inputs: ['className', 'dataMolId'],
  host: {
    '[class]': 'classes()',
    '[attr.data-mol-id]': 'dataMolId ?? null',
  },
  template: `<ng-content></ng-content>`,
})
export class EditorLayoutSidePanel {
  /** Extra classes. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string

  /**
   * Computes the side panel class list.
   * @returns The class string.
   */
  classes(): string {
    const cm = getClassMap()
    return cm.cn(cm.shrink0, this.className)
  }
}

/**
 * EditorLayout component.
 *
 * Three-region editor scaffold: sticky top bar + main canvas + optional side
 * panel. The host IS the outer `<div>` (`div[mol-editor-layout]`), matching
 * React's root exactly. The top bar, canvas and side panel are projected
 * slots (`[slot=topBar]`, `[slot=canvas]`, `[slot=sidePanel]`); default
 * projected content (`<ng-content></ng-content>`) allows composing freely
 * with compound sub-components or arbitrary children.
 *
 * Angular projection needs always-mounted `<ng-content>` capture points, so
 * both side-panel wrappers live in the template unconditionally and
 * {@link EditorLayout.reconcile} reconciles them against React's DOM.
 */
@Component({
  selector: 'div[mol-editor-layout]',
  standalone: true,
  hostDirectives: [MolPlacement],
  imports: [],
  inputs: ['sidePanelPosition', 'sidePanelOpen', 'className', 'dataMolId'],
  host: {
    '[class]': 'classes()',
    '[attr.data-mol-id]': 'dataMolId ?? null',
  },
  template: `<div #bar [style.position]="'sticky'" [style.top]="'0px'" [style.z-index]="'10'">
      <ng-content select="[slot=topBar]"></ng-content>
    </div>
    <div #row [class]="rowClasses()">
      <aside #leftPanel [class]="panelClasses()">
        <ng-content select="[slot=sidePanel]"></ng-content>
      </aside>
      <main #canvasEl [class]="canvasClasses()">
        <ng-content select="[slot=canvas]"></ng-content>
      </main>
      <aside #rightPanel [class]="panelClasses()">
        <ng-content select="[slot=sidePanel]"></ng-content>
      </aside>
    </div>
    <ng-content></ng-content>`,
})
export class EditorLayout {
  /** Side-panel position (defaults to `'right'` at read time). */
  sidePanelPosition?: 'left' | 'right'
  /** Whether the side panel is currently visible (defaults to `true`). */
  sidePanelOpen?: boolean
  /** Extra classes. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string

  /** The sticky top-bar container. */
  @ViewChild('bar') bar?: ElementRef<HTMLElement>
  /** The panel/canvas row container. */
  @ViewChild('row') row?: ElementRef<HTMLElement>
  /** The canvas container. */
  @ViewChild('canvasEl') canvasEl?: ElementRef<HTMLElement>
  /** The left side-panel capture wrapper (before the `<main>`). */
  @ViewChild('leftPanel') leftPanel?: ElementRef<HTMLElement>
  /** The right side-panel capture wrapper (after the `<main>`). */
  @ViewChild('rightPanel') rightPanel?: ElementRef<HTMLElement>

  private readonly hostRef = inject<ElementRef<HTMLElement>>(ElementRef)

  constructor() {
    usePlacement((hasContent) => this.reconcile(hasContent))
  }

  /**
   * The current class map.
   * @returns The UIClassMap.
   */
  cm(): UIClassMap {
    return getClassMap()
  }

  /**
   * Computes the wrapper class list (`cm.flex({ direction: 'col' })` +
   * `cm.h('screen')` + `className`).
   * @returns The class string.
   */
  classes(): string {
    return this.cm().cn(this.cm().flex({ direction: 'col' }), this.cm().h('screen'), this.className)
  }

  /**
   * Computes the panel/canvas row class (`cm.flex({ align: 'stretch' })` + `cm.flex1`).
   * @returns The class string.
   */
  rowClasses(): string {
    return this.cm().cn(this.cm().flex({ align: 'stretch' }), this.cm().flex1)
  }

  /**
   * Computes the side-panel class (`cm.shrink0`).
   * @returns The class string.
   */
  panelClasses(): string {
    return this.cm().cn(this.cm().shrink0)
  }

  /**
   * Computes the canvas class (`cm.flex1`).
   * @returns The class string.
   */
  canvasClasses(): string {
    return this.cm().cn(this.cm().flex1)
  }

  /**
   * Applies React's conditions: when legacy slots are provided (or no default
   * children are present), renders the sticky bar + canvas/panel row; when only
   * default children are projected, omits the empty legacy wrappers so children
   * compose directly inside the root container.
   *
   * @param hasContent - Reads whether a slot has content.
   */
  private reconcile(hasContent: SlotReader): void {
    const bar = this.bar?.nativeElement
    const row = this.row?.nativeElement
    const canvasEl = this.canvasEl?.nativeElement
    const left = this.leftPanel?.nativeElement
    const right = this.rightPanel?.nativeElement
    if (!bar || !row || !canvasEl || !left || !right) return

    const hasPanel = hasContent(left) || hasContent(right)
    const hasLegacy = hasContent(bar) || hasContent(canvasEl) || hasPanel
    const host = this.hostRef.nativeElement
    const hasDefaultChildren = Array.from(host.childNodes).some((node) => {
      if (node === bar || node === row) return false
      if (node.nodeType === Node.COMMENT_NODE) return false
      if (node.nodeType === Node.TEXT_NODE) return (node.textContent ?? '').length > 0
      return true
    })
    const showLegacy = hasLegacy || !hasDefaultChildren
    setElementPresent(bar, showLegacy)
    setElementPresent(row, showLegacy)

    const showPanel = showLegacy && hasPanel && (this.sidePanelOpen ?? true)
    const target = this.sidePanelPosition === 'left' ? left : right
    const other = target === left ? right : left
    // Angular projected the consumer's side-panel content into the first capture
    // point; render it in the shown side, or back in the capture when hidden.
    placeContent(left, target === left ? null : target)
    setElementPresent(target, showPanel)
    setElementPresent(other, false)
  }
}
