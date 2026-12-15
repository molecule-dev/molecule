/**
 * ListingCardBody component (React parity).
 *
 * @module
 */

import { NgTemplateOutlet } from '@angular/common'
import { Component, type ElementRef, type TemplateRef, ViewChild } from '@angular/core'

import {
  MolPlacement,
  placeContentBefore,
  setElementPresent,
  type SlotReader,
  usePlacement,
} from '@molecule/app-angular'
import type { UIClassMap } from '@molecule/app-ui'
import { getClassMap } from '@molecule/app-ui'
import { asTemplate } from '@molecule/app-ui-angular'

/** Whether a value renders as plain text (React renders strings and numbers). */
const hasText = (value: unknown): boolean =>
  typeof value === 'number' || (typeof value === 'string' && value !== '')

/**
 * The text React renders for a node-valued prop: a string or number as text,
 * and nothing for a node (which renders through a template outlet instead).
 *
 * @param value - The prop value.
 * @returns The text, or the empty string.
 */
const textOf = (value: unknown): string => {
  if (typeof value === 'string') return value
  if (typeof value === 'number') return String(value)
  return ''
}

/** Title heading region of a {@link ListingCardBody}. */
@Component({
  selector: 'h3[mol-listing-card-title]',
  standalone: true,
  inputs: ['className', 'dataMolId'],
  host: { '[class]': 'classes()', '[attr.data-mol-id]': 'dataMolId ?? null' },
  template: '<ng-content></ng-content>',
})
export class ListingCardTitle {
  /** Extra classes on the region. */
  className?: string
  /** Optional `data-mol-id` identifier. */
  dataMolId?: string
  /**
   * Merges the title styles with the caller's classes.
   * @returns The region classes.
   */
  classes(): string {
    const cm = getClassMap()
    return cm.cn(cm.textSize('base'), cm.fontWeight('semibold'), this.className)
  }
}

/** Secondary subtitle line of a {@link ListingCardBody}. */
@Component({
  selector: 'p[mol-listing-card-subtitle]',
  standalone: true,
  inputs: ['className', 'dataMolId'],
  host: { '[class]': 'classes()', '[attr.data-mol-id]': 'dataMolId ?? null' },
  template: '<ng-content></ng-content>',
})
export class ListingCardSubtitle {
  /** Extra classes on the region. */
  className?: string
  /** Optional `data-mol-id` identifier. */
  dataMolId?: string
  /**
   * Merges the subtitle styles with the caller's classes.
   * @returns The region classes.
   */
  classes(): string {
    const cm = getClassMap()
    return cm.cn(cm.textSize('sm'), this.className)
  }
}

/** Price or primary metric line of a {@link ListingCardBody}. */
@Component({
  selector: 'p[mol-listing-card-price]',
  standalone: true,
  inputs: ['className', 'dataMolId'],
  host: { '[class]': 'classes()', '[attr.data-mol-id]': 'dataMolId ?? null' },
  template: '<ng-content></ng-content>',
})
export class ListingCardPrice {
  /** Extra classes on the region. */
  className?: string
  /** Optional `data-mol-id` identifier. */
  dataMolId?: string
  /**
   * Merges the price styles with the caller's classes.
   * @returns The region classes.
   */
  classes(): string {
    const cm = getClassMap()
    return cm.cn(cm.textSize('lg'), cm.fontWeight('bold'), this.className)
  }
}

/** Metadata row of a {@link ListingCardBody}. */
@Component({
  selector: 'div[mol-listing-card-meta]',
  standalone: true,
  inputs: ['className', 'dataMolId'],
  host: { '[class]': 'classes()', '[attr.data-mol-id]': 'dataMolId ?? null' },
  template: '<ng-content></ng-content>',
})
export class ListingCardMeta {
  /** Extra classes on the region. */
  className?: string
  /** Optional `data-mol-id` identifier. */
  dataMolId?: string
  /**
   * Merges the metadata styles with the caller's classes.
   * @returns The region classes.
   */
  classes(): string {
    const cm = getClassMap()
    return cm.cn(cm.flex({ align: 'center', gap: 'sm', wrap: 'wrap' }), this.className)
  }
}

/**
 * ListingCardBody component.
 *
 * Body of a listing card — title / subtitle / price / meta rows stacked, or
 * composed directly with projected default content and
 * {@link ListingCardTitle} / {@link ListingCardSubtitle} /
 * {@link ListingCardPrice} / {@link ListingCardMeta}. The host IS the root
 * `div` (`div[mol-listing-card-body]`), matching React's root exactly. Node
 * rows are projected content (`[slot=<name>]`) or plain text inputs; an
 * optional row renders only while it has a text input or projected content, as
 * React's `{subtitle && <p>…}` does, and follows content a consumer projects
 * later.
 */
@Component({
  selector: 'div[mol-listing-card-body]',
  standalone: true,
  imports: [NgTemplateOutlet],
  hostDirectives: [MolPlacement],
  inputs: ['children', 'title', 'subtitle', 'price', 'meta', 'className'],
  host: {
    '[class]': 'classes()',
  },
  // prettier-ignore
  template: `<h3 #titleEl [class]="titleClasses()">@if (hasTitle()) {{{ title }}}<ng-content select="[slot=title]"></ng-content></h3><p #subtitleEl [class]="subtitleClasses()">@if (hasSubtitle()) {{{ subtitle }}}<ng-content select="[slot=subtitle]"></ng-content></p><p #priceEl [class]="priceClasses()">@if (hasPrice()) {{{ price }}}<ng-content select="[slot=price]"></ng-content></p><div #metaEl [class]="metaClasses()">@if (hasMeta()) {{{ meta }}}<ng-content select="[slot=meta]"></ng-content></div><span #defaultContent><ng-content></ng-content>@if (childrenTemplate(); as tpl) {<ng-container [ngTemplateOutlet]="tpl" />}{{ childrenText() }}</span>`,
})
export class ListingCardBody {
  /** Content supplied as an input or projected inside the card body. */
  children?: unknown
  /** Primary title / name — a text input, or `[slot=title]` projected content. */
  title?: unknown
  /** Secondary line — a text input, or `[slot=subtitle]` projected content. */
  subtitle?: unknown
  /** Price / metric line — a text input, or `[slot=price]` projected content. */
  price?: unknown
  /** Optional extras row — a text input, or `[slot=meta]` projected content. */
  meta?: unknown
  /** Extra classes. */
  className?: string

  /** The title heading (hidden while composed purely via default children). */
  @ViewChild('titleEl', { static: true }) private titleEl?: ElementRef<HTMLElement>
  /** The optional subtitle paragraph (a text input or projected content lands here). */
  @ViewChild('subtitleEl', { static: true }) private subtitleEl?: ElementRef<HTMLElement>
  /** The optional price paragraph. */
  @ViewChild('priceEl', { static: true }) private priceEl?: ElementRef<HTMLElement>
  /** The optional meta row. */
  @ViewChild('metaEl', { static: true }) private metaEl?: ElementRef<HTMLElement>
  /** Capture container for projected default children. */
  @ViewChild('defaultContent', { static: true })
  private defaultContent?: ElementRef<HTMLSpanElement>

  /**
   * Shows each optional row while it has a text input or projected content
   * (React's `{subtitle && <p>…}`); a row stays in the template, so content a
   * consumer projects later renders in it.
   */
  constructor() {
    usePlacement((hasContent) => this.syncRows(hasContent))
  }

  /**
   * Applies the rows' presence and unwraps default children.
   *
   * @param hasContent - Reads whether a slot has content.
   */
  private syncRows(hasContent: SlotReader): void {
    const content = this.defaultContent?.nativeElement
    const composed = hasContent(content)
    const titleEl = this.titleEl?.nativeElement
    setElementPresent(
      titleEl,
      !composed || this.hasTitle() || (titleEl !== undefined && hasContent(titleEl)),
    )
    const row = (el: HTMLElement | undefined, text: boolean): void =>
      setElementPresent(el, text || (el !== undefined && hasContent(el)))
    row(this.subtitleEl?.nativeElement, this.hasSubtitle())
    row(this.priceEl?.nativeElement, this.hasPrice())
    row(this.metaEl?.nativeElement, this.hasMeta())
    setElementPresent(content, false)
    placeContentBefore(content, content)
  }

  /**
   * Reads children passed as text.
   * @returns The plain-text children input.
   */
  childrenText(): string {
    return textOf(this.children)
  }

  /**
   * Reads children passed as a template.
   * @returns The template supplied as children, when present.
   */
  childrenTemplate(): TemplateRef<unknown> | null {
    return asTemplate(this.children)
  }

  /**
   * The current class map.
   * @returns The UIClassMap.
   */
  cm(): UIClassMap {
    return getClassMap()
  }

  /**
   * The root class list (React's `cm.cn(cm.stack(1), cm.sp('p', 3), className)`).
   * @returns The class string.
   */
  classes(): string {
    const cm = this.cm()
    return cm.cn(cm.stack(1), cm.sp('p', 3), this.className)
  }

  /**
   * The title heading's class list (React's
   * `cm.cn(cm.textSize('base'), cm.fontWeight('semibold'))`).
   * @returns The class string.
   */
  titleClasses(): string {
    const cm = this.cm()
    return cm.cn(cm.textSize('base'), cm.fontWeight('semibold'))
  }

  /**
   * The subtitle paragraph's class list (React's `cm.textSize('sm')`).
   * @returns The class string.
   */
  subtitleClasses(): string {
    return this.cm().textSize('sm')
  }

  /**
   * The price paragraph's class list (React's
   * `cm.cn(cm.textSize('lg'), cm.fontWeight('bold'))`).
   * @returns The class string.
   */
  priceClasses(): string {
    const cm = this.cm()
    return cm.cn(cm.textSize('lg'), cm.fontWeight('bold'))
  }

  /**
   * The meta row's class list (React's
   * `cm.flex({ align: 'center', gap: 'sm', wrap: 'wrap' })`).
   * @returns The class string.
   */
  metaClasses(): string {
    return this.cm().flex({ align: 'center', gap: 'sm', wrap: 'wrap' })
  }

  /**
   * Whether a text title input renders (a projected title is not text).
   * @returns True when the title renders as text.
   */
  hasTitle(): boolean {
    return hasText(this.title)
  }

  /**
   * Whether a text subtitle input renders (React's `subtitle && …`).
   * @returns True when the subtitle renders as text.
   */
  hasSubtitle(): boolean {
    return hasText(this.subtitle)
  }

  /**
   * Whether a text price input renders (React's `price && …`).
   * @returns True when the price renders as text.
   */
  hasPrice(): boolean {
    return hasText(this.price)
  }

  /**
   * Whether a text meta input renders (React's `meta && …`).
   * @returns True when the meta renders as text.
   */
  hasMeta(): boolean {
    return hasText(this.meta)
  }
}
