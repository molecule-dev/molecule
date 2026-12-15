/**
 * DetailHeader component (React parity).
 *
 * @module
 */

import type { ElementRef } from '@angular/core'
import { Component, ViewChild } from '@angular/core'

import { MolPlacement, setElementPresent, usePlacement } from '@molecule/app-angular'
import type { UIClassMap } from '@molecule/app-ui'
import { getClassMap } from '@molecule/app-ui'
import { styleText } from '@molecule/app-ui-angular'

/** React's sticky inline style, written to the DOM the way React writes it. */
const STICKY_STYLE = { position: 'sticky', top: 0, zIndex: 10 } as const

/**
 * DetailHeader component.
 *
 * Header row for a detail page — leading slot + title/subtitle + status +
 * actions, with optional meta row and search slot. The host IS the root
 * `<header>` (`header[mol-detail-header]`), matching React's root exactly.
 * The title, subtitle, leading, status, actions, meta and search content is
 * projected (`[slot=<name>]`); a string `title` or `subtitle` input renders
 * as text. Same props, same DOM as
 * `@molecule/app-detail-header-react`'s `DetailHeader`.
 *
 * The optional subtitle `<p>` and meta row stay in the template so their
 * `<ng-content>` capture points always mount, and leave the page while nothing
 * renders in them, as React's `{subtitle && …}` and `{meta && …}` render no
 * such element.
 */
@Component({
  selector: 'header[mol-detail-header]',
  standalone: true,
  imports: [],
  inputs: ['title', 'subtitle', 'sticky', 'className', 'dataMolId'],
  hostDirectives: [MolPlacement],
  host: {
    '[class]': 'classes()',
    '[attr.data-mol-id]': 'dataMolId ?? null',
    '[style]': 'stickyStyleText()',
  },
  // prettier-ignore
  template: `<div #mainRowEl [class]="cm().flex({ justify: 'between', align: 'center', gap: 'md', wrap: 'wrap' })"><div #leftGroupEl [class]="cm().flex({ align: 'center', gap: 'sm' })"><ng-content select="[slot=leading]" /><div [class]="cm().stack(1)"><div #titleRowEl [class]="cm().flex({ align: 'center', gap: 'sm' })"><h1 #titleEl [class]="cm().cn(cm().textSize('2xl'), cm().fontWeight('bold'))">@if (hasTitle) {<ng-container>{{ title }}</ng-container>}<ng-content select="[slot=title]" /></h1><ng-content select="[slot=status]" /></div><p #subtitleEl [class]="cm().textSize('sm')">@if (hasSubtitle) {<ng-container>{{ subtitle }}</ng-container>}<ng-content select="[slot=subtitle]" /></p></div></div><div #rightGroupEl [class]="cm().flex({ align: 'center', gap: 'sm' })"><ng-content select="[slot=search]" /><ng-content select="[slot=actions]" /></div></div><div #metaEl [class]="cm().flex({ align: 'center', gap: 'sm', wrap: 'wrap' })"><ng-content select="[slot=meta]" /></div><ng-content></ng-content>`,
})
export class DetailHeader {
  /** Primary heading — a string input, or `[slot=title]` projected content. */
  title?: unknown
  /** Optional subtitle shown below the title — a string input, or `[slot=subtitle]` content. */
  subtitle?: unknown
  /** Whether to render with a sticky-top style (position: sticky). */
  sticky?: boolean
  /** Extra classes. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string

  /** The legacy top row (detached when composing with children only). */
  @ViewChild('mainRowEl', { static: true }) private mainRowEl?: ElementRef<HTMLDivElement>
  /** The left group holding `[slot=leading]` plus the heading stack. */
  @ViewChild('leftGroupEl', { static: true }) private leftGroupEl?: ElementRef<HTMLDivElement>
  /** The title row holding `<h1>` plus `[slot=status]`. */
  @ViewChild('titleRowEl', { static: true }) private titleRowEl?: ElementRef<HTMLDivElement>
  /** The heading element holding the title slot. */
  @ViewChild('titleEl', { static: true }) private titleEl?: ElementRef<HTMLHeadingElement>
  /** The right group holding `[slot=search]` and `[slot=actions]`. */
  @ViewChild('rightGroupEl', { static: true }) private rightGroupEl?: ElementRef<HTMLDivElement>
  /** The subtitle paragraph (always in the heading column; detached while it has nothing to render). */
  @ViewChild('subtitleEl', { static: true }) private subtitleEl?: ElementRef<HTMLParagraphElement>
  /** The meta row (always a root sibling; detached while it has nothing to render). */
  @ViewChild('metaEl', { static: true }) private metaEl?: ElementRef<HTMLDivElement>

  /**
   * Keeps the legacy main row, optional subtitle, and meta row on the page
   * only while they render an input or projected content, re-decided whenever
   * either changes (a slot taken away and given back included).
   */
  constructor() {
    usePlacement((hasContent) => {
      const subtitle = this.subtitleEl?.nativeElement
      const subtitlePresent = this.hasSubtitle || (subtitle ? hasContent(subtitle) : false)
      setElementPresent(subtitle, subtitlePresent)

      const mainRow = this.mainRowEl?.nativeElement
      const titleEl = this.titleEl?.nativeElement
      const leftGroup = this.leftGroupEl?.nativeElement
      const titleRow = this.titleRowEl?.nativeElement
      const rightGroup = this.rightGroupEl?.nativeElement
      const hasMainRow =
        this.hasTitle ||
        this.subtitle !== undefined ||
        subtitlePresent ||
        (titleEl ? hasContent(titleEl) : false) ||
        (rightGroup ? hasContent(rightGroup) : false) ||
        (leftGroup ? hasContent.nodes(leftGroup).length > 1 : false) ||
        (titleRow ? hasContent.nodes(titleRow).length > 1 : false)
      setElementPresent(mainRow, hasMainRow)

      const meta = this.metaEl?.nativeElement
      setElementPresent(meta, meta ? hasContent(meta) : false)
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
   * Computes the header class list (React's `cm.cn(cm.stack(2), className)`).
   * @returns The class string.
   */
  classes(): string {
    return this.cm().cn(this.cm().stack(2), this.className)
  }

  /**
   * The header's inline style text (React's
   * `style={sticky ? { position: 'sticky', top: 0, zIndex: 10 } : undefined}`);
   * null when not sticky, so no `style` attribute renders.
   * @returns The style text or null.
   */
  stickyStyleText(): string | null {
    return this.sticky ? styleText(STICKY_STYLE) : null
  }

  /**
   * Whether a text title input renders (a projected title is not).
   * @returns True when the title input renders as text.
   */
  get hasTitle(): boolean {
    return this.title !== undefined && this.title !== null
  }

  /**
   * Whether a text subtitle input is present.
   * @returns True when the subtitle input renders as text.
   */
  get hasSubtitle(): boolean {
    return this.subtitle !== undefined && this.subtitle !== null && this.subtitle !== ''
  }
}

/**
 * Top flex row for a composed {@link DetailHeader}.
 */
@Component({
  selector: 'div[mol-detail-header-main]',
  standalone: true,
  inputs: ['className', 'dataMolId'],
  host: {
    '[class]': 'classes()',
    '[attr.data-mol-id]': 'dataMolId ?? null',
  },
  template: `<ng-content></ng-content>`,
})
export class DetailHeaderMain {
  /** Extra classes on the main row. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string

  /**
   * Computes the main row class list.
   * @returns The class string.
   */
  classes(): string {
    const cm = getClassMap()
    return cm.cn(
      cm.flex({ justify: 'between', align: 'center', gap: 'md', wrap: 'wrap' }),
      this.className,
    )
  }
}

/**
 * Primary heading for a composed {@link DetailHeader}.
 */
@Component({
  selector: 'h1[mol-detail-header-title]',
  standalone: true,
  inputs: ['className', 'dataMolId'],
  host: {
    '[class]': 'classes()',
    '[attr.data-mol-id]': 'dataMolId ?? null',
  },
  template: `<ng-content></ng-content>`,
})
export class DetailHeaderTitle {
  /** Extra classes on the `<h1>` element. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string

  /**
   * Computes the title class list.
   * @returns The class string.
   */
  classes(): string {
    const cm = getClassMap()
    return cm.cn(cm.textSize('2xl'), cm.fontWeight('bold'), this.className)
  }
}

/**
 * Subtitle paragraph for a composed {@link DetailHeader}.
 */
@Component({
  selector: 'p[mol-detail-header-subtitle]',
  standalone: true,
  inputs: ['className', 'dataMolId'],
  host: {
    '[class]': 'classes()',
    '[attr.data-mol-id]': 'dataMolId ?? null',
  },
  template: `<ng-content></ng-content>`,
})
export class DetailHeaderSubtitle {
  /** Extra classes on the `<p>` element. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string

  /**
   * Computes the subtitle class list.
   * @returns The class string.
   */
  classes(): string {
    const cm = getClassMap()
    return cm.cn(cm.textSize('sm'), this.className)
  }
}

/**
 * Action controls group for a composed {@link DetailHeader}.
 */
@Component({
  selector: 'div[mol-detail-header-actions]',
  standalone: true,
  inputs: ['className', 'dataMolId'],
  host: {
    '[class]': 'classes()',
    '[attr.data-mol-id]': 'dataMolId ?? null',
  },
  template: `<ng-content></ng-content>`,
})
export class DetailHeaderActions {
  /** Extra classes on the actions group. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string

  /**
   * Computes the actions group class list.
   * @returns The class string.
   */
  classes(): string {
    const cm = getClassMap()
    return cm.cn(cm.flex({ align: 'center', gap: 'sm' }), this.className)
  }
}

/**
 * Metadata / chips row for a composed {@link DetailHeader}.
 */
@Component({
  selector: 'div[mol-detail-header-meta]',
  standalone: true,
  inputs: ['className', 'dataMolId'],
  host: {
    '[class]': 'classes()',
    '[attr.data-mol-id]': 'dataMolId ?? null',
  },
  template: `<ng-content></ng-content>`,
})
export class DetailHeaderMeta {
  /** Extra classes on the meta row. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string

  /**
   * Computes the meta row class list.
   * @returns The class string.
   */
  classes(): string {
    const cm = getClassMap()
    return cm.cn(cm.flex({ align: 'center', gap: 'sm', wrap: 'wrap' }), this.className)
  }
}
