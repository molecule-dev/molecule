/**
 * PageHeader component (React parity).
 *
 * @module
 */

import { Component, ElementRef, inject, ViewChild } from '@angular/core'

import {
  heldElement,
  MolPlacement,
  setElementPresent,
  type SlotReader,
  usePlacement,
} from '@molecule/app-angular'
import type { UIClassMap } from '@molecule/app-ui'
import { getClassMap } from '@molecule/app-ui'

/** Two-column main row for composing a {@link PageHeader}. */
@Component({
  selector: 'div[mol-page-header-row]',
  standalone: true,
  inputs: ['className', 'dataMolId'],
  host: {
    '[class]': 'classes()',
    '[attr.data-mol-id]': 'dataMolId ?? null',
  },
  template: `<ng-content></ng-content>`,
})
export class PageHeaderRow {
  /** Extra classes. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string

  /**
   * The current class map.
   * @returns The UIClassMap.
   */
  cm(): UIClassMap {
    return getClassMap()
  }

  /**
   * Computes the row's class list.
   * @returns The class string.
   */
  classes(): string {
    return this.cm().cn(
      this.cm().flex({ justify: 'between', align: 'start', gap: 'md' }),
      this.className,
    )
  }
}

/** Leading icon + title group for composing a {@link PageHeaderRow}. */
@Component({
  selector: 'div[mol-page-header-heading]',
  standalone: true,
  inputs: ['className', 'dataMolId'],
  host: {
    '[class]': 'classes()',
    '[attr.data-mol-id]': 'dataMolId ?? null',
  },
  template: `<ng-content></ng-content>`,
})
export class PageHeaderHeading {
  /** Extra classes. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string

  /**
   * The current class map.
   * @returns The UIClassMap.
   */
  cm(): UIClassMap {
    return getClassMap()
  }

  /**
   * Computes the heading group's class list.
   * @returns The class string.
   */
  classes(): string {
    return this.cm().cn(this.cm().flex({ align: 'center', gap: 'sm' }), this.className)
  }
}

/** Primary heading (`<h1>`) for composing a {@link PageHeader}. */
@Component({
  selector: 'h1[mol-page-header-title]',
  standalone: true,
  inputs: ['emphasis', 'className', 'dataMolId'],
  host: {
    '[class]': 'classes()',
    '[attr.data-mol-id]': 'dataMolId ?? null',
  },
  template: `<ng-content></ng-content>`,
})
export class PageHeaderTitle {
  /** Title emphasis level (`'normal'` by default). */
  emphasis?: 'normal' | 'extrabold'
  /** Extra classes. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string

  /**
   * The current class map.
   * @returns The UIClassMap.
   */
  cm(): UIClassMap {
    return getClassMap()
  }

  /**
   * Computes the heading's class list.
   * @returns The class string.
   */
  classes(): string {
    return this.cm().cn(
      this.cm().textSize(this.emphasis === 'extrabold' ? '4xl' : '3xl'),
      this.cm().fontWeight(this.emphasis === 'extrabold' ? 'extrabold' : 'bold'),
      this.className,
    )
  }
}

/** Supporting subheading paragraph for composing a {@link PageHeader}. */
@Component({
  selector: 'p[mol-page-header-subtitle]',
  standalone: true,
  inputs: ['className', 'dataMolId'],
  host: {
    '[class]': 'classes()',
    '[attr.data-mol-id]': 'dataMolId ?? null',
  },
  template: `<ng-content></ng-content>`,
})
export class PageHeaderSubtitle {
  /** Extra classes. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string

  /**
   * The current class map.
   * @returns The UIClassMap.
   */
  cm(): UIClassMap {
    return getClassMap()
  }

  /**
   * Computes the subtitle's class list.
   * @returns The class string.
   */
  classes(): string {
    return this.cm().cn(this.cm().textSize('base'), this.className)
  }
}

/** Right-aligned actions cluster for composing a {@link PageHeader}. */
@Component({
  selector: 'div[mol-page-header-actions]',
  standalone: true,
  inputs: ['className', 'dataMolId'],
  host: {
    '[class]': 'classes()',
    '[attr.data-mol-id]': 'dataMolId ?? null',
  },
  template: `<ng-content></ng-content>`,
})
export class PageHeaderActions {
  /** Extra classes. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string

  /**
   * The current class map.
   * @returns The UIClassMap.
   */
  cm(): UIClassMap {
    return getClassMap()
  }

  /**
   * Computes the actions cluster's class list.
   * @returns The class string.
   */
  classes(): string {
    return this.cm().cn(this.cm().flex({ align: 'center', gap: 'sm' }), this.className)
  }
}

/** Metadata row for composing a {@link PageHeader}. */
@Component({
  selector: 'div[mol-page-header-meta]',
  standalone: true,
  inputs: ['className', 'dataMolId'],
  host: {
    '[class]': 'classes()',
    '[attr.data-mol-id]': 'dataMolId ?? null',
  },
  template: `<ng-content></ng-content>`,
})
export class PageHeaderMeta {
  /** Extra classes. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string

  /**
   * The current class map.
   * @returns The UIClassMap.
   */
  cm(): UIClassMap {
    return getClassMap()
  }

  /**
   * Computes the meta row's class list.
   * @returns The class string.
   */
  classes(): string {
    return this.cm().cn(
      this.cm().flex({ align: 'center', gap: 'sm', wrap: 'wrap' }),
      this.className,
    )
  }
}

/**
 * PageHeader component.
 *
 * Standard page-top header with optional breadcrumbs, leading icon,
 * title / subtitle pair, meta row, and right-aligned actions. The host IS the
 * outer `<header>` (`header[mol-page-header]`), matching React's root exactly.
 * Layout: breadcrumbs, then a two-column row with title+subtitle on the left
 * and actions on the right, then optional meta.
 *
 * Node props are projected content: `breadcrumbs` is `[slot=breadcrumbs]`,
 * `icon` `[slot=icon]`, `title` `[slot=title]`, `subtitle` `[slot=subtitle]`,
 * `actions` `[slot=actions]` and `meta` `[slot=meta]`. React omits the
 * subtitle paragraph, the action row and the meta row when their node is
 * absent, so those wrappers are removed while their projection is empty and
 * restored in place when content is projected again.
 */
@Component({
  selector: 'header[mol-page-header]',
  standalone: true,
  hostDirectives: [MolPlacement],
  inputs: ['emphasis', 'children', 'className', 'dataMolId'],
  host: {
    '[class]': 'classes()',
    '[attr.data-mol-id]': 'dataMolId ?? null',
  },
  // prettier-ignore
  template: `<ng-content select="[slot=breadcrumbs]"></ng-content><div #rowEl [class]="rowClasses()"><div #leftEl [class]="leftClasses()"><ng-content select="[slot=icon]"></ng-content><div #stackEl [class]="stackClasses()"><h1 #titleEl [class]="titleClasses()"><ng-content select="[slot=title]"></ng-content></h1><p #subtitleEl [class]="subtitleClasses()"><ng-content select="[slot=subtitle]"></ng-content></p></div></div><div #actionsEl [class]="leftClasses()"><ng-content select="[slot=actions]"></ng-content></div></div><div #metaEl [class]="metaClasses()"><ng-content select="[slot=meta]"></ng-content></div><ng-content></ng-content>`,
})
export class PageHeader {
  /** The host element: the root `<header>` React renders. */
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef)

  /** Title emphasis level (`'normal'` by default at read time). */
  emphasis?: 'normal' | 'extrabold'
  /** Composable children are projected; input accepted for prop parity. */
  children?: unknown
  /** Extra classes on the outer wrapper. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string

  /** The main two-column row (detached when composing purely with children). */
  @ViewChild('rowEl') rowEl?: ElementRef<HTMLElement>
  /** The left icon + title stack wrapper. */
  @ViewChild('leftEl') leftEl?: ElementRef<HTMLElement>
  /** The title/subtitle stack. */
  @ViewChild('stackEl') stackEl?: ElementRef<HTMLElement>
  /** The title heading. */
  @ViewChild('titleEl') titleEl?: ElementRef<HTMLElement>
  /** The subtitle paragraph (React renders it only while a subtitle exists). */
  @ViewChild('subtitleEl') subtitleEl?: ElementRef<HTMLElement>
  /** The action row (React renders it only while an action exists). */
  @ViewChild('actionsEl') actionsEl?: ElementRef<HTMLElement>
  /** The meta row (React renders it only while meta exists). */
  @ViewChild('metaEl') metaEl?: ElementRef<HTMLElement>

  constructor() {
    usePlacement((hasContent) => this.sync(hasContent))
  }

  /**
   * The current class map.
   * @returns The UIClassMap.
   */
  cm(): UIClassMap {
    return getClassMap()
  }

  /**
   * Computes the wrapper class list (`cm.stack(3)` plus `className`).
   * @returns The class string.
   */
  classes(): string {
    return this.cm().cn(this.cm().stack(3), this.className)
  }

  /**
   * The title row's class (`cm.flex({ justify: 'between', align: 'start', gap: 'md' })`).
   * @returns The class string.
   */
  rowClasses(): string {
    return this.cm().flex({ justify: 'between', align: 'start', gap: 'md' })
  }

  /**
   * The icon + title column's class (`cm.flex({ align: 'center', gap: 'sm' })`).
   * @returns The class string.
   */
  leftClasses(): string {
    return this.cm().flex({ align: 'center', gap: 'sm' })
  }

  /**
   * The title/subtitle stack's class (`cm.stack(1)`).
   * @returns The class string.
   */
  stackClasses(): string {
    return this.cm().stack(1)
  }

  /**
   * The title's class: 4xl extrabold for `emphasis="extrabold"`, else 3xl bold.
   * @returns The class string.
   */
  titleClasses(): string {
    return this.cm().cn(
      this.cm().textSize(this.emphasis === 'extrabold' ? '4xl' : '3xl'),
      this.cm().fontWeight(this.emphasis === 'extrabold' ? 'extrabold' : 'bold'),
    )
  }

  /**
   * The subtitle paragraph's class (`cm.textSize('base')`).
   * @returns The class string.
   */
  subtitleClasses(): string {
    return this.cm().textSize('base')
  }

  /**
   * The meta row's class (`cm.flex({ align: 'center', gap: 'sm', wrap: 'wrap' })`).
   * @returns The class string.
   */
  metaClasses(): string {
    return this.cm().flex({ align: 'center', gap: 'sm', wrap: 'wrap' })
  }

  /**
   * Withholds the optional regions React omits, and restores the ones with
   * content.
   *
   * @param hasContent - Reads whether a slot has content.
   */
  private sync(hasContent: SlotReader): void {
    const row = this.rowEl?.nativeElement
    const left = this.leftEl?.nativeElement
    const stack = this.stackEl?.nativeElement
    const title = this.titleEl?.nativeElement
    const subtitle = this.subtitleEl?.nativeElement
    const actions = this.actionsEl?.nativeElement
    const meta = this.metaEl?.nativeElement

    const isContent = (node: Node): boolean => {
      if (node.nodeType === Node.COMMENT_NODE) return false
      if (node.nodeType === Node.TEXT_NODE) return (node.textContent ?? '').length > 0
      return true
    }

    let seenRow = false
    let seenMeta = false
    let hasBreadcrumbs = false
    let hasDefaultChildren = false
    for (const node of Array.from(this.host.nativeElement.childNodes)) {
      if (node === row || heldElement(node) === row) {
        seenRow = true
        continue
      }
      if (node === meta || heldElement(node) === meta) {
        seenMeta = true
        continue
      }
      if (!isContent(node)) continue
      if (!seenRow) hasBreadcrumbs = true
      else if (seenMeta) hasDefaultChildren = true
    }

    const hasIcon = left
      ? Array.from(left.childNodes).some((node) => node !== stack && isContent(node))
      : false
    const hasTitle = hasContent(title)
    const hasSubtitle = hasContent(subtitle)
    const hasActions = hasContent(actions)
    const hasMeta = hasContent(meta)
    const hasLegacy = hasBreadcrumbs || hasIcon || hasTitle || hasSubtitle || hasActions || hasMeta
    const showLegacy = hasLegacy || !hasDefaultChildren

    setElementPresent(row, showLegacy)
    setElementPresent(subtitle, showLegacy && hasSubtitle)
    setElementPresent(actions, showLegacy && hasActions)
    setElementPresent(meta, showLegacy && hasMeta)
  }
}
