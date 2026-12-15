/**
 * SettingsSection component (React parity).
 *
 * @module
 */

import { NgTemplateOutlet } from '@angular/common'
import { Component, type ElementRef, signal, type TemplateRef, ViewChild } from '@angular/core'

import {
  MolPlacement,
  placeContent,
  placeContentBefore,
  setElementPresent,
  usePlacement,
} from '@molecule/app-angular'
import type { UIClassMap } from '@molecule/app-ui'
import { getClassMap } from '@molecule/app-ui'

import { hasText, isTemplate } from './slots.js'

/**
 * Header container for composing a {@link SettingsSection}.
 */
@Component({
  selector: 'header[mol-settings-section-header]',
  standalone: true,
  inputs: ['className', 'dataMolId'],
  host: {
    '[class]': 'classes()',
    '[attr.data-mol-id]': 'dataMolId ?? null',
  },
  template: `<ng-content></ng-content>`,
})
export class SettingsSectionHeader {
  /** Header content, projected as default content. */
  children?: unknown
  /** Extra classes. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string

  /**
   * Computes the header's class list (`cm.cn(cm.stack(1), className)`).
   * @returns The class string.
   */
  classes(): string {
    const cm = getClassMap()
    return cm.cn(cm.stack(1), this.className)
  }
}

/**
 * Heading element for composing a {@link SettingsSection}.
 */
@Component({
  selector: 'h2[mol-settings-section-title]',
  standalone: true,
  inputs: ['className', 'dataMolId'],
  host: {
    '[class]': 'classes()',
    '[attr.data-mol-id]': 'dataMolId ?? null',
  },
  template: `<ng-content></ng-content>`,
})
export class SettingsSectionTitle {
  /** Section heading content, projected as default content. */
  children?: unknown
  /** Extra classes. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string

  /**
   * Computes the title's class list (`cm.cn(cm.textSize('lg'), cm.fontWeight('semibold'), className)`).
   * @returns The class string.
   */
  classes(): string {
    const cm = getClassMap()
    return cm.cn(cm.textSize('lg'), cm.fontWeight('semibold'), this.className)
  }
}

/**
 * Description paragraph for composing a {@link SettingsSection}.
 */
@Component({
  selector: 'p[mol-settings-section-description]',
  standalone: true,
  inputs: ['className', 'dataMolId'],
  host: {
    '[class]': 'classes()',
    '[attr.data-mol-id]': 'dataMolId ?? null',
  },
  template: `<ng-content></ng-content>`,
})
export class SettingsSectionDescription {
  /** Description content, projected as default content. */
  children?: unknown
  /** Extra classes. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string

  /**
   * Computes the description's class list (`cm.cn(cm.textSize('sm'), className)`).
   * @returns The class string.
   */
  classes(): string {
    const cm = getClassMap()
    return cm.cn(cm.textSize('sm'), this.className)
  }
}

/**
 * Footer action row for composing a {@link SettingsSection}.
 */
@Component({
  selector: 'footer[mol-settings-section-footer]',
  standalone: true,
  inputs: ['className', 'dataMolId'],
  host: {
    '[class]': 'classes()',
    '[attr.data-mol-id]': 'dataMolId ?? null',
  },
  template: `<ng-content></ng-content>`,
})
export class SettingsSectionFooter {
  /** Footer actions or status content, projected as default content. */
  children?: unknown
  /** Extra classes. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string

  /**
   * Computes the footer's class list (`cm.cn(cm.flex({ justify: 'end', align: 'center', gap: 'sm' }), className)`).
   * @returns The class string.
   */
  classes(): string {
    const cm = getClassMap()
    return cm.cn(cm.flex({ justify: 'end', align: 'center', gap: 'sm' }), this.className)
  }
}

/**
 * One configuration section inside a settings page.
 *
 * Card-wrapped, with a title / description header, body content and an
 * optional footer action row. The host IS the Card `<div>`
 * (`div[mol-settings-section]`), matching React's root exactly: the Card's
 * `elevated` variant, `md` padding and the callers' `className` /
 * `data-mol-id` are the host's. `title`, `description` and `footer` are
 * projected content (`[slot=title]`, `[slot=description]`, `[slot=footer]`)
 * or plain text; the optional regions render only when React would render
 * them.
 */
@Component({
  selector: 'div[mol-settings-section]',
  standalone: true,
  hostDirectives: [MolPlacement],
  imports: [NgTemplateOutlet],
  inputs: ['title', 'description', 'footer', 'className', 'dataMolId'],
  host: {
    '[class]': 'classes()',
    '[attr.data-mol-id]': 'dataMolId ?? null',
  },
  // prettier-ignore
  template: `<div [class]="innerClasses()"><header #headerEl [class]="headerClasses()"><h2 #titleEl [class]="titleClasses()">@if (titleTemplate(); as titleTpl) {<ng-container [ngTemplateOutlet]="titleTpl" />}@else if (hasTitleText()) {<ng-container>{{ textOf(title) }}</ng-container>}<ng-content select="[slot=title]"></ng-content></h2><p #descriptionEl [class]="descriptionClasses()">@if (descriptionTemplate(); as descriptionTpl) {<ng-container [ngTemplateOutlet]="descriptionTpl" />}@else if (hasDescriptionText()) {<ng-container>{{ textOf(description) }}</ng-container>}<ng-content select="[slot=description]"></ng-content></p></header><div #bodyEl><ng-content></ng-content></div><footer #footerEl [class]="footerClasses()">@if (footerTemplate(); as footerTpl) {<ng-container [ngTemplateOutlet]="footerTpl" />}@else if (hasFooterText()) {<ng-container>{{ textOf(footer) }}</ng-container>}<ng-content select="[slot=footer]"></ng-content></footer></div>`,
})
export class SettingsSection {
  /** Section heading — a projected node template, or plain text. */
  title?: unknown
  /** Optional description under the heading — a projected node template, or plain text. */
  description?: unknown
  /** Section body, projected as the element's default content. */
  children?: unknown
  /** Optional footer row — a projected node template, or plain text. */
  footer?: unknown
  /** Extra classes on the Card. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string

  /** The optional header wrapper (omitted when composing directly with children). */
  @ViewChild('headerEl', { static: true }) private headerEl?: ElementRef<HTMLElement>
  /** The optional title heading (its projected nodes or input decide whether it shows). */
  @ViewChild('titleEl', { static: true }) private titleEl?: ElementRef<HTMLElement>
  /** The optional description paragraph (its projected nodes decide whether it shows). */
  @ViewChild('descriptionEl', { static: true })
  private descriptionEl?: ElementRef<HTMLElement>
  /** The body wrapper (present in legacy mode; unwrapped when composing directly with children). */
  @ViewChild('bodyEl', { static: true }) private bodyEl?: ElementRef<HTMLElement>
  /** The optional footer row (its projected nodes decide whether it shows). */
  @ViewChild('footerEl', { static: true }) private footerEl?: ElementRef<HTMLElement>

  /** Whether a `[slot=description]` projection landed (placement decides). */
  private readonly descriptionShown = signal(false)
  /** Whether a `[slot=footer]` projection landed (placement decides). */
  private readonly footerShown = signal(false)

  /**
   * Keeps the optional regions on the page only while they render a text
   * input, a node template or projected content, re-decided whenever any of
   * them changes (a slot taken away and given back included).
   */
  constructor() {
    usePlacement((hasContent) => {
      const headerEl = this.headerEl?.nativeElement
      const titleEl = this.titleEl?.nativeElement
      const descriptionEl = this.descriptionEl?.nativeElement
      const bodyEl = this.bodyEl?.nativeElement
      const footerEl = this.footerEl?.nativeElement
      const showTitle =
        this.hasTitleText() || isTemplate(this.title) || (titleEl ? hasContent(titleEl) : false)
      const showDescription =
        this.hasDescriptionText() ||
        isTemplate(this.description) ||
        (descriptionEl ? hasContent(descriptionEl) : false)
      const showFooter =
        this.hasFooterText() || isTemplate(this.footer) || (footerEl ? hasContent(footerEl) : false)
      const showLegacy = showTitle || showDescription || showFooter
      this.descriptionShown.set(showDescription)
      this.footerShown.set(showFooter)
      setElementPresent(headerEl, showLegacy)
      setElementPresent(descriptionEl, showLegacy && showDescription)
      setElementPresent(footerEl, showLegacy && showFooter)
      if (showLegacy) {
        placeContent(bodyEl, null)
        setElementPresent(bodyEl, true)
      } else if (bodyEl) {
        placeContentBefore(bodyEl, bodyEl)
        setElementPresent(bodyEl, false)
      }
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
   * The host's class list — Card's own computation with React's defaults
   * (`elevated` variant, `md` padding) and the caller's `className`.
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
   * The body stack's class (`cm.stack(4)`).
   * @returns The class string.
   */
  innerClasses(): string {
    return this.cm().stack(4)
  }

  /**
   * The header's class (`cm.stack(1)`).
   * @returns The class string.
   */
  headerClasses(): string {
    return this.cm().stack(1)
  }

  /**
   * The title's class list (`cm.cn(cm.textSize('lg'), cm.fontWeight('semibold'))`).
   * @returns The class string.
   */
  titleClasses(): string {
    return this.cm().cn(this.cm().textSize('lg'), this.cm().fontWeight('semibold'))
  }

  /**
   * The description's class (`cm.textSize('sm')`).
   * @returns The class string.
   */
  descriptionClasses(): string {
    return this.cm().textSize('sm')
  }

  /**
   * The footer row's class (`cm.flex({ justify: 'end', align: 'center', gap: 'sm' })`).
   * @returns The class string.
   */
  footerClasses(): string {
    return this.cm().flex({ justify: 'end', align: 'center', gap: 'sm' })
  }

  /**
   * The title as a template, when the caller passed a node.
   * @returns The title template, or null.
   */
  titleTemplate(): TemplateRef<unknown> | null {
    return isTemplate(this.title) ? this.title : null
  }

  /**
   * The description as a template, when the caller passed a node.
   * @returns The description template, or null.
   */
  descriptionTemplate(): TemplateRef<unknown> | null {
    return isTemplate(this.description) ? this.description : null
  }

  /**
   * The footer as a template, when the caller passed a node.
   * @returns The footer template, or null.
   */
  footerTemplate(): TemplateRef<unknown> | null {
    return isTemplate(this.footer) ? this.footer : null
  }

  /**
   * Whether the title input renders as text (React renders strings and numbers).
   * @returns True when the title is text.
   */
  hasTitleText(): boolean {
    return typeof this.title === 'string' || typeof this.title === 'number'
  }

  /**
   * Whether the description input renders as truthy text (React's `description && …`).
   * @returns True when the description text renders.
   */
  hasDescriptionText(): boolean {
    return hasText(this.description)
  }

  /**
   * Whether the footer input renders as truthy text (React's `footer && …`).
   * @returns True when the footer text renders.
   */
  hasFooterText(): boolean {
    return hasText(this.footer)
  }

  /**
   * Whether the description paragraph renders: React's `description && …` on
   * the text input, a template, or projected content.
   * @returns True when the paragraph shows.
   */
  showDescription(): boolean {
    return this.hasDescriptionText() || isTemplate(this.description) || this.descriptionShown()
  }

  /**
   * Whether the footer row renders: React's `footer && …` on the text input, a
   * template, or projected content.
   * @returns True when the footer shows.
   */
  showFooter(): boolean {
    return this.hasFooterText() || isTemplate(this.footer) || this.footerShown()
  }
}
