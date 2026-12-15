/**
 * DetailPageLayout component (React parity).
 *
 * @module
 */

import { Component, type ElementRef, ViewChild } from '@angular/core'

import {
  MolPlacement,
  placeContent,
  rendersNode,
  setElementPresent,
  type SlotReader,
  usePlacement,
} from '@molecule/app-angular'
import type { UIClassMap } from '@molecule/app-ui'
import { getClassMap } from '@molecule/app-ui'

const SIDEBAR_WIDTH = { sm: 64, md: 80, lg: 96 } as const

/**
 * DetailPageLayout component.
 *
 * Two- or three-row detail-page scaffold: breadcrumb (optional), top bar
 * (optional sticky), two-column body with a main region and an optional
 * sidebar on either side. The host IS the outer `<div>`
 * (`div[mol-detail-page-layout]`), matching React's root exactly. The layout
 * uses ClassMap tokens (`cm.stack(4)`, `cm.flex`, `cm.flex1`) so the bonded
 * styling layer controls the visual treatment.
 *
 * The four regions are projected content (`[slot=breadcrumb]`,
 * `[slot=topBar]`, `[slot=main]`, `[slot=sidebar]`). React renders the
 * sidebar inside an `<aside>` that exists only when a sidebar is supplied and
 * sits before or after the main column per `sidebarPosition`. The template
 * holds one `<aside>` at each position — the projection slot must exist for
 * `[slot=sidebar]` content — and the projection is placed into whichever one
 * React would render, with neither left in the DOM when no sidebar content was
 * projected.
 */
@Component({
  selector: 'div[mol-detail-page-layout]',
  standalone: true,
  hostDirectives: [MolPlacement],
  inputs: [
    'breadcrumb',
    'topBar',
    'main',
    'sidebar',
    'sidebarPosition',
    'sidebarWidth',
    'className',
    'dataMolId',
  ],
  host: {
    '[class]': 'classes()',
    '[attr.data-mol-id]': 'dataMolId ?? null',
  },
  template: `<ng-content select="[slot=breadcrumb]"></ng-content
    ><ng-content select="[slot=topBar]"></ng-content>
    <div #bodyEl [class]="bodyClasses()">
      <aside #leftAside [style.flex-basis]="sidebarBasis()" [style.flex-shrink]="'0'">
        <ng-content select="[slot=sidebar]"></ng-content>
      </aside>
      <main #mainEl [class]="mainClasses()">
        <div #mainStackEl [class]="stackClasses()">
          {{ mainText() }}<ng-content select="[slot=main]"></ng-content>
        </div>
      </main>
      <aside #rightAside [style.flex-basis]="sidebarBasis()" [style.flex-shrink]="'0'"></aside>
    </div>
    <ng-content></ng-content>`,
})
export class DetailPageLayout {
  /** Breadcrumb rendered above everything (projected `[slot=breadcrumb]` content). */
  breadcrumb?: unknown
  /** Sticky top bar (projected `[slot=topBar]` content). */
  topBar?: unknown
  /** Main content column (string/number or projected `[slot=main]` content). */
  main?: unknown
  /** Optional sidebar column (projected `[slot=sidebar]` content). */
  sidebar?: unknown
  /** Sidebar position — `'right'` default or `'left'`. */
  sidebarPosition?: 'left' | 'right'
  /** Sidebar width preset. Defaults to `'md'`. */
  sidebarWidth?: 'sm' | 'md' | 'lg'
  /** Extra classes on the outer wrapper. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string

  /** The two-column body row (detached when neither main nor sidebar is provided). */
  @ViewChild('bodyEl') bodyEl?: ElementRef<HTMLDivElement>
  /** The main column's inner stack holding the main slot. */
  @ViewChild('mainStackEl') mainStackEl?: ElementRef<HTMLDivElement>
  /** The sidebar aside at React's left position (the projection capture point). */
  @ViewChild('leftAside') leftAside?: ElementRef<HTMLElement>
  /** The sidebar aside at React's right position. */
  @ViewChild('rightAside') rightAside?: ElementRef<HTMLElement>

  constructor() {
    usePlacement((hasContent) => this.placeRegions(hasContent))
  }

  /**
   * The current class map.
   * @returns The UIClassMap.
   */
  cm(): UIClassMap {
    return getClassMap()
  }

  /**
   * Computes the wrapper class list.
   * @returns The class string.
   */
  classes(): string {
    return this.cm().cn(this.cm().stack(4), this.className)
  }

  /**
   * The body row's class (`cm.flex({ align, gap, direction })`).
   * @returns The class string.
   */
  bodyClasses(): string {
    return this.cm().cn(
      this.cm().flex({
        align: 'start',
        gap: 'lg',
        direction: this.position() === 'left' ? 'row' : 'row',
      }),
    )
  }

  /**
   * The main column's class (`cm.flex1`), through `cn()` so a token that is a
   * function in the bonded map resolves to its string.
   * @returns The class string.
   */
  mainClasses(): string {
    return this.cm().cn(this.cm().flex1)
  }

  /**
   * The main column's inner stack class (`cm.stack(4)`).
   * @returns The class string.
   */
  stackClasses(): string {
    return this.cm().stack(4)
  }

  /**
   * The main input's text (when passed as a string or number rather than a projected slot).
   * @returns The text, or `''` for projected content.
   */
  mainText(): string {
    return typeof this.main === 'string' || typeof this.main === 'number' ? String(this.main) : ''
  }

  /**
   * The sidebar position (React's default parameter).
   * @returns `'left'` or `'right'`.
   */
  position(): 'left' | 'right' {
    return this.sidebarPosition ?? 'right'
  }

  /**
   * The sidebar's fixed flex-basis width from the preset (React's default
   * parameter: an `undefined` binding must not erase the `'md'` default).
   * @returns The CSS width.
   */
  sidebarBasis(): string {
    return `${SIDEBAR_WIDTH[this.sidebarWidth ?? 'md'] * 4}px`
  }

  /**
   * Renders the legacy two-column body only when `main` or `sidebar` is
   * provided, and places the sidebar aside where React would render it.
   *
   * @param hasContent - Reads whether a slot has content.
   */
  private placeRegions(hasContent: SlotReader): void {
    const body = this.bodyEl?.nativeElement
    const mainStack = this.mainStackEl?.nativeElement
    const left = this.leftAside?.nativeElement
    const right = this.rightAside?.nativeElement
    if (!left || !right) return
    const hasSidebar = hasContent(left)
    const hasMain = rendersNode(this.main) || (mainStack ? hasContent(mainStack, 1) : false)
    const hasBody = hasMain || hasSidebar
    if (body) setElementPresent(body, hasBody)
    const onRight = hasSidebar && this.position() === 'right'
    if (onRight) placeContent(left, right)
    else placeContent(left, null)
    setElementPresent(left, hasSidebar && !onRight)
    setElementPresent(right, onRight)
  }
}

/**
 * Two-column body row for a composed {@link DetailPageLayout}.
 */
@Component({
  selector: 'div[mol-detail-page-layout-body]',
  standalone: true,
  inputs: ['className', 'dataMolId'],
  host: {
    '[class]': 'classes()',
    '[attr.data-mol-id]': 'dataMolId ?? null',
  },
  template: `<ng-content></ng-content>`,
})
export class DetailPageLayoutBody {
  /** Extra classes on the body row. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string

  /**
   * Computes the body row class list.
   * @returns The class string.
   */
  classes(): string {
    const cm = getClassMap()
    return cm.cn(cm.flex({ align: 'start', gap: 'lg', direction: 'row' }), this.className)
  }
}

/**
 * Main content column for a composed {@link DetailPageLayout}.
 */
@Component({
  selector: 'main[mol-detail-page-layout-main]',
  standalone: true,
  inputs: ['className', 'dataMolId'],
  host: {
    '[class]': 'classes()',
    '[attr.data-mol-id]': 'dataMolId ?? null',
  },
  template: `<div [class]="stackClasses()"><ng-content></ng-content></div>`,
})
export class DetailPageLayoutMain {
  /** Extra classes on the `<main>` element. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string

  /**
   * Computes the main column class list.
   * @returns The class string.
   */
  classes(): string {
    const cm = getClassMap()
    return cm.cn(cm.flex1, this.className)
  }

  /**
   * Computes the inner stack class.
   * @returns The class string.
   */
  stackClasses(): string {
    return getClassMap().stack(4)
  }
}

/**
 * Sidebar column for a composed {@link DetailPageLayout}.
 */
@Component({
  selector: 'aside[mol-detail-page-layout-sidebar]',
  standalone: true,
  inputs: ['width', 'className', 'dataMolId'],
  host: {
    '[class]': 'classes()',
    '[attr.data-mol-id]': 'dataMolId ?? null',
    '[style.flex-basis]': 'sidebarBasis()',
    '[style.flex-shrink]': "'0'",
  },
  template: `<ng-content></ng-content>`,
})
export class DetailPageLayoutSidebar {
  /** Sidebar width preset. Defaults to `'md'`. */
  width?: 'sm' | 'md' | 'lg'
  /** Extra classes on the `<aside>` element. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string

  /**
   * Computes the sidebar class list.
   * @returns The class string or null when omitted.
   */
  classes(): string | null {
    return this.className ? getClassMap().cn(this.className) : null
  }

  /**
   * Computes the sidebar's fixed flex-basis width.
   * @returns The CSS width.
   */
  sidebarBasis(): string {
    return `${SIDEBAR_WIDTH[this.width ?? 'md'] * 4}px`
  }
}
