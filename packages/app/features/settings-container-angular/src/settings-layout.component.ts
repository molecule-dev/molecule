/**
 * SettingsLayout component (React parity).
 *
 * @module
 */

import { NgTemplateOutlet } from '@angular/common'
import { Component, type ElementRef, signal, type TemplateRef, ViewChild } from '@angular/core'

import { MolPlacement, setElementPresent, usePlacement } from '@molecule/app-angular'
import type { UIClassMap } from '@molecule/app-ui'
import { getClassMap } from '@molecule/app-ui'

import { hasText, isTemplate } from './slots.js'

/**
 * Two-column settings-page scaffold.
 *
 * Optional sidebar on the left, content on the right, optional (non-sticky)
 * header above both. The host IS the outer `<div>` (`div[mol-settings-layout]`),
 * matching React's root exactly. Node props are projected content:
 * `[slot=header]` lands above the columns, `[slot=sidebar]` inside the
 * `<aside>` (omitted when no sidebar content is supplied), and everything else
 * in the main content column.
 */
@Component({
  selector: 'div[mol-settings-layout]',
  standalone: true,
  hostDirectives: [MolPlacement],
  imports: [NgTemplateOutlet],
  inputs: ['sidebar', 'header', 'className', 'dataMolId'],
  host: {
    '[class]': 'classes()',
    '[attr.data-mol-id]': 'dataMolId ?? null',
  },
  // prettier-ignore
  template: `<ng-content select="[slot=header]"></ng-content>@if (headerTemplate(); as headerTpl) {<ng-container [ngTemplateOutlet]="headerTpl" />}<div [class]="rowClasses()"><aside #asideEl [class]="asideClasses()">@if (sidebarTemplate(); as sidebarTpl) {<ng-container [ngTemplateOutlet]="sidebarTpl" />}@else if (hasSidebarText()) {<ng-container>{{ textOf(sidebar) }}</ng-container>}<ng-content select="[slot=sidebar]"></ng-content></aside><main [class]="mainClasses()"><div [class]="contentClasses()"><ng-content></ng-content></div></main></div>`,
})
export class SettingsLayout {
  /** Optional left-side navigation — a template, `[slot=sidebar]` content, or plain text. */
  sidebar?: unknown
  /** Optional header (breadcrumb, title, save button) — a template or projected `[slot=header]` content. */
  header?: unknown
  /** Extra classes on the outer wrapper. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string

  /** The optional sidebar container (its projected nodes decide whether it shows). */
  @ViewChild('asideEl', { static: true }) private asideEl?: ElementRef<HTMLElement>

  /** Whether a `[slot=sidebar]` projection landed (placement decides). */
  private readonly sidebarShown = signal(false)

  /**
   * Keeps the `<aside>` column in the DOM only while sidebar content is
   * provided (text input, template, or projected `[slot=sidebar]` content).
   */
  constructor() {
    usePlacement((hasContent) => {
      const asideEl = this.asideEl?.nativeElement
      const showAside =
        this.hasSidebarText() || isTemplate(this.sidebar) || (asideEl ? hasContent(asideEl) : false)
      this.sidebarShown.set(showAside)
      setElementPresent(asideEl, showAside)
    })
  }

  /**
   * The current class map.
   * @returns The UIClassMap.
   */
  cm(): UIClassMap {
    return getClassMap()
  }

  /**
   * Renders a text value the way React renders a node string.
   * @param value - The prop value.
   * @returns The text to render, or `''` when there is nothing.
   */
  textOf(value: unknown): string {
    return value === null || value === undefined ? '' : String(value)
  }

  /**
   * The outer wrapper's class list (React's `cm.cn(cm.stack(4), className)`).
   * @returns The class string.
   */
  classes(): string {
    return this.cm().cn(this.cm().stack(4), this.className)
  }

  /**
   * The header as a template, when the caller passed a node rather than
   * projected content.
   * @returns The header template, or null.
   */
  headerTemplate(): TemplateRef<unknown> | null {
    return isTemplate(this.header) ? this.header : null
  }

  /**
   * The sidebar as a template, when the caller passed a node rather than
   * projected content.
   * @returns The sidebar template, or null.
   */
  sidebarTemplate(): TemplateRef<unknown> | null {
    return isTemplate(this.sidebar) ? this.sidebar : null
  }

  /**
   * Whether the sidebar input renders as truthy text (React's `sidebar && …`).
   * @returns True when the sidebar text renders.
   */
  hasSidebarText(): boolean {
    return hasText(this.sidebar)
  }

  /**
   * Whether the `<aside>` column renders.
   * @returns True when the sidebar shows.
   */
  showSidebar(): boolean {
    return this.hasSidebarText() || isTemplate(this.sidebar) || this.sidebarShown()
  }

  /**
   * The column row's class (`cm.flex({ align: 'start', gap: 'lg' })`).
   * @returns The class string.
   */
  rowClasses(): string {
    return this.cm().flex({ align: 'start', gap: 'lg' })
  }

  /**
   * The sidebar column's class (`cm.shrink0`).
   * @returns The class string.
   */
  asideClasses(): string {
    return this.cm().cn(this.cm().shrink0)
  }

  /**
   * The content column's class (`cm.flex1`).
   * @returns The class string.
   */
  mainClasses(): string {
    return this.cm().cn(this.cm().flex1)
  }

  /**
   * The content stack's class (`cm.stack(6)`).
   * @returns The class string.
   */
  contentClasses(): string {
    return this.cm().cn(this.cm().stack(6))
  }
}
