/**
 * InfoCard component (React parity).
 *
 * @module
 */

import { Component, ElementRef, inject, NgModule, ViewChild } from '@angular/core'

import {
  MolPlacement,
  provideDomPlacement,
  setElementPresent,
  usePlacement,
} from '@molecule/app-angular'
import type { UIClassMap } from '@molecule/app-ui'
import { getClassMap } from '@molecule/app-ui'

import { DefinitionList } from './definition-list.component.js'
import type { DefinitionField } from './types.js'

/** Provides slot placement when the card is imported by a standalone application. */
@NgModule({ providers: [provideDomPlacement()] })
class InfoCardPlacementModule {}

/**
 * InfoCard component.
 *
 * Card wrapping a `<dl mol-definition-list>` of metadata fields. The host IS
 * the card's root `<div>` (`div[mol-info-card]`), matching React's root
 * exactly: React renders `<Card className data-mol-id>` — whose Card defaults
 * are variant `elevated` and padding `md` — so the host wears that same class
 * list. The heading, its leading icon and the header actions are projected
 * content (`[slot=title]`, `[slot=icon]`, `[slot=actions]`).
 *
 * Used all over CRM/helpdesk/finance detail pages (CompanyInfoCard,
 * DealInfoCard, TicketDetailsCard, TransactionDetailsCard) — same shape
 * everywhere, only the fields differ.
 */
@Component({
  selector: 'div[mol-info-card]',
  standalone: true,
  imports: [DefinitionList, InfoCardPlacementModule],
  hostDirectives: [MolPlacement],
  inputs: ['fields', 'columns', 'className', 'dataMolId'],
  host: {
    '[class]': 'classes()',
    '[attr.data-mol-id]': 'dataMolId ?? null',
  },
  template: ` <div #stack [class]="stackClasses()">
      <header #header [class]="headerClasses()">
        <div #leading [class]="innerClasses()">
          <ng-content select="[slot=icon]" />
          <h3 #heading [class]="titleClasses()"><ng-content select="[slot=title]" /></h3>
        </div>
        <ng-content select="[slot=actions]" />
      </header>
      <dl #list mol-definition-list [fields]="fields" [columns]="columnsValue()"></dl>
    </div>
    <ng-content></ng-content>`,
})
export class InfoCard {
  /** Structured fields to display. */
  fields?: DefinitionField[]
  /** Grid column count (React's default parameter: `1` at read time). */
  columns?: 1 | 2 | 3
  /** Extra classes on the outer Card. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string

  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef)
  /** Field list, included by default when the consumer supplies no children. */
  @ViewChild('list', { static: true, read: ElementRef }) private list?: ElementRef<HTMLElement>

  /** Shared stack containing the legacy header and field list. */
  @ViewChild('stack', { static: true }) private stack?: ElementRef<HTMLElement>
  /** Actions follow the built-in leading group in this header. */
  @ViewChild('header', { static: true }) private header?: ElementRef<HTMLElement>
  /** Icons precede the heading in this group. */
  @ViewChild('leading', { static: true }) private leading?: ElementRef<HTMLElement>
  /** Projected title content. */
  @ViewChild('heading', { static: true }) private heading?: ElementRef<HTMLElement>

  /** Show the legacy layout while it contains fields or projected header content. */
  constructor() {
    usePlacement((hasContent) => {
      const heading = this.heading?.nativeElement
      const leading = this.leading?.nativeElement
      const header = this.header?.nativeElement
      const hasTitle = hasContent(heading)
      const hasIcon = leading != null && hasContent.nodes(leading).length > 1
      const hasActions = hasContent(header, 1)
      const showList = this.fields != null || !hasContent(this.host.nativeElement, 1)
      setElementPresent(this.list?.nativeElement, showList)
      setElementPresent(heading, showList || hasTitle)
      setElementPresent(this.stack?.nativeElement, showList || hasTitle || hasIcon || hasActions)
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
   * The effective column count (React's `columns = 1` default).
   * @returns The column count.
   */
  columnsValue(): 1 | 2 | 3 {
    return this.columns ?? 1
  }

  /**
   * The host's class list: the Card surface React renders (variant
   * `elevated`, padding `md`, not interactive) plus `className`.
   * @returns The class string.
   */
  classes(): string {
    return this.cm().cn(
      this.cm().card({ variant: 'elevated' }),
      this.cm().cardPadding('md'),
      this.className,
    )
  }

  /**
   * The body class (`cm.stack(3)`).
   * @returns The class string.
   */
  stackClasses(): string {
    return this.cm().stack(3)
  }

  /**
   * The header class (`cm.flex({ justify: 'between', align: 'center', gap: 'sm' })`).
   * @returns The class string.
   */
  headerClasses(): string {
    return this.cm().flex({ justify: 'between', align: 'center', gap: 'sm' })
  }

  /**
   * The heading row class (`cm.flex({ align: 'center', gap: 'sm' })`).
   * @returns The class string.
   */
  innerClasses(): string {
    return this.cm().flex({ align: 'center', gap: 'sm' })
  }

  /**
   * The title class (`cm.textSize('base')` + `cm.fontWeight('semibold')`).
   * @returns The class string.
   */
  titleClasses(): string {
    return this.cm().cn(this.cm().textSize('base'), this.cm().fontWeight('semibold'))
  }
}

/** Heading and actions row for a composed InfoCard. */
@Component({
  selector: 'header[mol-info-card-header]',
  standalone: true,
  inputs: ['className', 'dataMolId'],
  host: { '[class]': 'classes()', '[attr.data-mol-id]': 'dataMolId ?? null' },
  template: '<ng-content></ng-content>',
})
export class InfoCardHeader {
  /** Extra classes on the region. */
  className?: string
  /** Optional selector for the region. */
  dataMolId?: string

  /**
   * Computes the region classes.
   * @returns The merged class string.
   */
  classes(): string {
    const cm = getClassMap()
    return cm.cn(cm.flex({ justify: 'between', align: 'center', gap: 'sm' }), this.className)
  }
}

/** Card heading for a composed InfoCard. */
@Component({
  selector: 'h3[mol-info-card-title]',
  standalone: true,
  inputs: ['className', 'dataMolId'],
  host: { '[class]': 'classes()', '[attr.data-mol-id]': 'dataMolId ?? null' },
  template: '<ng-content></ng-content>',
})
export class InfoCardTitle {
  /** Extra classes on the region. */
  className?: string
  /** Optional selector for the region. */
  dataMolId?: string

  /**
   * Computes the region classes.
   * @returns The merged class string.
   */
  classes(): string {
    const cm = getClassMap()
    return cm.cn(cm.textSize('base'), cm.fontWeight('semibold'), this.className)
  }
}

/** Action controls for a composed InfoCard. */
@Component({
  selector: 'div[mol-info-card-actions]',
  standalone: true,
  inputs: ['className', 'dataMolId'],
  host: { '[class]': 'classes()', '[attr.data-mol-id]': 'dataMolId ?? null' },
  template: '<ng-content></ng-content>',
})
export class InfoCardActions {
  /** Extra classes on the region. */
  className?: string
  /** Optional selector for the region. */
  dataMolId?: string

  /**
   * Computes the region classes.
   * @returns The merged class string.
   */
  classes(): string {
    const cm = getClassMap()
    return cm.cn(cm.flex({ align: 'center', gap: 'sm' }), this.className)
  }
}

/** Stacked card content for a composed InfoCard. */
@Component({
  selector: 'div[mol-info-card-body]',
  standalone: true,
  inputs: ['className', 'dataMolId'],
  host: { '[class]': 'classes()', '[attr.data-mol-id]': 'dataMolId ?? null' },
  template: '<ng-content></ng-content>',
})
export class InfoCardBody {
  /** Extra classes on the region. */
  className?: string
  /** Optional selector for the region. */
  dataMolId?: string

  /**
   * Computes the region classes.
   * @returns The merged class string.
   */
  classes(): string {
    const cm = getClassMap()
    return cm.cn(cm.stack(3), this.className)
  }
}
