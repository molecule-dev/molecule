/**
 * EmptyState component (React parity).
 *
 * @module
 */

import { NgTemplateOutlet } from '@angular/common'
import { Component, ElementRef, inject, signal, type TemplateRef, ViewChild } from '@angular/core'

import {
  MolPlacement,
  placeContentBefore,
  placeElementBefore,
  rendersNode,
  setElementPresent,
  type SlotReader,
  usePlacement,
} from '@molecule/app-angular'
import type { UIClassMap } from '@molecule/app-ui'
import { getClassMap } from '@molecule/app-ui'

import type { EmptyStateProps } from './types.js'

/**
 * Circular icon badge for composing an {@link EmptyState}.
 */
@Component({
  selector: 'div[mol-empty-state-icon]',
  standalone: true,
  imports: [],
  inputs: ['size', 'className', 'dataMolId'],
  host: {
    '[class]': 'classes()',
    '[attr.data-mol-id]': 'dataMolId ?? null',
  },
  template: `<ng-content></ng-content>`,
})
export class EmptyStateIcon {
  /** Visual scale tier. Defaults to `'lg'`. */
  size?: 'sm' | 'md' | 'lg'
  /** Extra classes. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string

  /**
   * Computes the icon badge class list.
   * @returns The class string.
   */
  classes(): string {
    const cm = getClassMap()
    return cm.cn(
      this.size === 'sm' ? cm.w(8) : this.size === 'md' ? cm.w(12) : cm.w(20),
      this.size === 'sm' ? cm.h(8) : this.size === 'md' ? cm.h(12) : cm.h(20),
      cm.roundedFull,
      cm.flex({ align: 'center', justify: 'center' }),
      this.size === 'sm' ? cm.sp('mb', 2) : this.size === 'md' ? cm.sp('mb', 4) : cm.sp('mb', 6),
      this.className,
    )
  }
}

/**
 * Heading element (`<h2>`–`<h6>`) for composing an {@link EmptyState}.
 */
@Component({
  selector: 'mol-empty-state-title',
  standalone: true,
  hostDirectives: [MolPlacement],
  imports: [NgTemplateOutlet],
  inputs: ['size', 'headingLevel', 'className', 'dataMolId'],
  // prettier-ignore
  template: `<ng-template #body><ng-content></ng-content></ng-template>@switch (headingLevel) {@case (2) {<h2 #heading [class]="classes()" [attr.data-mol-id]="dataMolId ?? null"><ng-container [ngTemplateOutlet]="body" /></h2>}@case (4) {<h4 #heading [class]="classes()" [attr.data-mol-id]="dataMolId ?? null"><ng-container [ngTemplateOutlet]="body" /></h4>}@case (5) {<h5 #heading [class]="classes()" [attr.data-mol-id]="dataMolId ?? null"><ng-container [ngTemplateOutlet]="body" /></h5>}@case (6) {<h6 #heading [class]="classes()" [attr.data-mol-id]="dataMolId ?? null"><ng-container [ngTemplateOutlet]="body" /></h6>}@default {<h3 #heading [class]="classes()" [attr.data-mol-id]="dataMolId ?? null"><ng-container [ngTemplateOutlet]="body" /></h3>}}`,
})
export class EmptyStateTitle {
  /** Visual scale tier. Defaults to `'lg'`. */
  size?: 'sm' | 'md' | 'lg'
  /** Semantic heading level (`h2`–`h6`). Defaults to `3`. */
  headingLevel?: 2 | 3 | 4 | 5 | 6
  /** Extra classes. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string

  @ViewChild('heading') private heading?: ElementRef<HTMLElement>
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef)

  constructor() {
    usePlacement(() => {
      const el = this.heading?.nativeElement
      if (el) placeElementBefore(el, this.host.nativeElement)
      setElementPresent(this.host.nativeElement, false)
    })
  }

  /**
   * Computes the heading class list.
   * @returns The class string.
   */
  classes(): string {
    const cm = getClassMap()
    return cm.cn(
      this.size === 'sm'
        ? cm.textSize('sm')
        : this.size === 'md'
          ? cm.textSize('lg')
          : cm.textSize('2xl'),
      this.size === 'sm' || this.size === 'md' ? cm.fontWeight('semibold') : cm.fontWeight('bold'),
      this.size === 'sm' || this.size === 'md' ? cm.sp('mb', 1) : cm.sp('mb', 2),
      this.className,
    )
  }
}

/**
 * Supporting description paragraph for composing an {@link EmptyState}.
 */
@Component({
  selector: 'p[mol-empty-state-description]',
  standalone: true,
  imports: [],
  inputs: ['className', 'dataMolId'],
  host: {
    '[class]': 'classes()',
    '[attr.data-mol-id]': 'dataMolId ?? null',
  },
  template: `<ng-content></ng-content>`,
})
export class EmptyStateDescription {
  /** Extra classes. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string

  /**
   * Computes the description class list.
   * @returns The class string.
   */
  classes(): string {
    const cm = getClassMap()
    return cm.cn(cm.maxW('md'), this.className)
  }
}

/**
 * Actions wrapper for composing an {@link EmptyState}.
 */
@Component({
  selector: 'div[mol-empty-state-actions]',
  standalone: true,
  imports: [],
  inputs: ['className', 'dataMolId'],
  host: {
    '[class]': 'classes()',
    '[attr.data-mol-id]': 'dataMolId ?? null',
  },
  template: `<ng-content></ng-content>`,
})
export class EmptyStateActions {
  /** Extra classes. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string

  /**
   * Computes the actions wrapper class list.
   * @returns The class string.
   */
  classes(): string {
    const cm = getClassMap()
    return cm.cn(cm.sp('mt', 4), this.className)
  }
}

/**
 * Whether a node-valued prop is an Angular template (a node) rather than plain
 * text. Checked structurally — `TemplateRef` is a type-only import in the
 * emitted metadata, so `instanceof` is not dependable across bundles.
 *
 * @param value - The prop value.
 * @returns True when it can be rendered with `ngTemplateOutlet`.
 */
const isTemplate = (value: unknown): value is TemplateRef<unknown> =>
  typeof value === 'object' &&
  value !== null &&
  typeof (value as TemplateRef<unknown>).createEmbeddedView === 'function'

/**
 * Renders a text value the way React renders a node string.
 *
 * @param value - The prop value.
 * @returns The text to render, or `null` when there is none.
 */
const textOf = (value: unknown): string | null =>
  typeof value === 'string' || typeof value === 'number' ? String(value) : null

/**
 * Generic centred empty-state panel for lists, feeds, boards, and tables.
 *
 * Renders a vertical stack of [icon, title, description, action]. Typography
 * and spacing come from the wired ClassMap; per-app accent chrome (dashed
 * borders, tinted backgrounds, gradient CTAs) is passed via `className` on the
 * outer element.
 *
 * The host IS the outer `<section>` (`section[mol-empty-state]`), matching
 * React's root exactly. Node props are an input (a string, or a `TemplateRef`)
 * or projected content: `[slot=icon]`, `[slot=title]`, `[slot=description]` and
 * `[slot=action]`.
 *
 * This is the Angular counterpart of `@molecule/app-empty-state-react`.
 *
 * @remarks
 * Angular projection needs the `<ng-content>` capture points mounted, so the
 * optional icon badge and description render optimistically and
 * {@link EmptyState.reconcile} takes the ones React would not render out of the
 * DOM ({@link setElementPresent}). A selected `view` owns its message: the
 * view's own content is rendered, so an app passes either a view or the generic
 * message, never both.
 */
@Component({
  selector: 'section[mol-empty-state]',
  standalone: true,
  hostDirectives: [MolPlacement],
  imports: [NgTemplateOutlet],
  inputs: [
    'icon',
    'title',
    'description',
    'action',
    'view',
    'size',
    'headingLevel',
    'dataMolId',
    'className',
    'iconWrapperClassName',
  ],
  host: {
    '[class]': 'classes()',
    '[attr.data-mol-id]': 'dataMolId ?? null',
  },
  // prettier-ignore
  template: `<ng-template #titleContent>@if (templateOf(content().title); as tpl) {<ng-container [ngTemplateOutlet]="tpl" />} @else if (textOf(content().title); as t) {{{ t }}}<ng-content select="[slot=title]"></ng-content></ng-template><div #iconEl [class]="iconWrapperClasses()">@if (templateOf(icon); as tpl) {<ng-container [ngTemplateOutlet]="tpl" />} @else if (textOf(icon); as t) {{{ t }}}<ng-content select="[slot=icon]"></ng-content></div>@switch (headingLevel) {@case (2) {<h2 #headingEl [class]="titleClasses()"><ng-container [ngTemplateOutlet]="titleContent" /></h2>}@case (4) {<h4 #headingEl [class]="titleClasses()"><ng-container [ngTemplateOutlet]="titleContent" /></h4>}@case (5) {<h5 #headingEl [class]="titleClasses()"><ng-container [ngTemplateOutlet]="titleContent" /></h5>}@case (6) {<h6 #headingEl [class]="titleClasses()"><ng-container [ngTemplateOutlet]="titleContent" /></h6>}@default {<h3 #headingEl [class]="titleClasses()"><ng-container [ngTemplateOutlet]="titleContent" /></h3>}}<p #descriptionEl [class]="descriptionClasses()">@if (templateOf(content().description); as tpl) {<ng-container [ngTemplateOutlet]="tpl" />} @else if (textOf(content().description); as t) {{{ t }}}<ng-content select="[slot=description]"></ng-content></p><div #actionEl>@if (templateOf(content().action); as tpl) {<ng-container [ngTemplateOutlet]="tpl" />} @else if (textOf(content().action); as t) {{{ t }}}<ng-content select="[slot=action]"></ng-content></div><ng-content></ng-content>`,
})
export class EmptyState {
  /** Visual — an icon node as a `TemplateRef`, a string, or `[slot=icon]` content. */
  icon?: unknown
  /** Primary heading for a general, unselected collection. */
  title?: unknown
  /** Supporting description shown below the heading. */
  description?: unknown
  /** Optional action for a general empty state. */
  action?: unknown
  /** The selected view's translated message and required recovery element. */
  view?: EmptyStateProps['view']
  /** Visual scale tier. Defaults to `'lg'`. */
  size?: 'sm' | 'md' | 'lg'
  /** Semantic heading level (`h2`–`h6`). Defaults to `3`. */
  headingLevel?: 2 | 3 | 4 | 5 | 6
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
  /** Override outer wrapper classes (for per-app dashed-border, background, padding, etc.). */
  className?: string
  /** Override the icon-badge wrapper classes. */
  iconWrapperClassName?: string

  /** The optional icon badge (the projected icon lands here). */
  @ViewChild('iconEl') private iconEl?: ElementRef<HTMLElement>
  /** The legacy heading element. */
  @ViewChild('headingEl') private headingEl?: ElementRef<HTMLElement>
  /** The optional description paragraph (the projected description lands here). */
  @ViewChild('descriptionEl') private descriptionEl?: ElementRef<HTMLElement>
  /** The action's capture point (the projected action lands here). */
  @ViewChild('actionEl') private actionEl?: ElementRef<HTMLElement>

  private readonly hostRef = inject<ElementRef<HTMLElement>>(ElementRef)

  /** Whether a `[slot=icon]` projection landed. */
  private readonly iconProjected = signal(false)
  /** Whether a `[slot=description]` projection landed. */
  private readonly descriptionProjected = signal(false)
  /** Whether a `[slot=action]` projection landed. */
  private readonly actionProjected = signal(false)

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
   * The host's class list (React's root `<section>` classes).
   * @returns The class string.
   */
  classes(): string {
    const cm = this.cm()
    return cm.cn(
      cm.flex({ direction: 'col', align: 'center', justify: 'center' }),
      cm.textCenter,
      this.size === 'sm' ? cm.sp('p', 4) : this.size === 'md' ? cm.sp('p', 6) : cm.sp('p', 12),
      this.className,
    )
  }

  /**
   * The icon badge's class list.
   * @returns The class string.
   */
  iconWrapperClasses(): string {
    const cm = this.cm()
    return cm.cn(
      this.size === 'sm' ? cm.w(8) : this.size === 'md' ? cm.w(12) : cm.w(20),
      this.size === 'sm' ? cm.h(8) : this.size === 'md' ? cm.h(12) : cm.h(20),
      cm.roundedFull,
      cm.flex({ align: 'center', justify: 'center' }),
      this.size === 'sm' ? cm.sp('mb', 2) : this.size === 'md' ? cm.sp('mb', 4) : cm.sp('mb', 6),
      this.iconWrapperClassName,
    )
  }

  /**
   * The heading's class list.
   * @returns The class string.
   */
  titleClasses(): string {
    const cm = this.cm()
    return cm.cn(
      this.size === 'sm'
        ? cm.textSize('sm')
        : this.size === 'md'
          ? cm.textSize('lg')
          : cm.textSize('2xl'),
      this.size === 'sm' || this.size === 'md' ? cm.fontWeight('semibold') : cm.fontWeight('bold'),
      this.size === 'sm' || this.size === 'md' ? cm.sp('mb', 1) : cm.sp('mb', 2),
    )
  }

  /**
   * The description paragraph's class list (React's `mb` follows a present action).
   * @returns The class string.
   */
  descriptionClasses(): string {
    const cm = this.cm()
    return cm.cn(
      cm.maxW('md'),
      this.showAction()
        ? this.size === 'sm'
          ? cm.sp('mb', 3)
          : this.size === 'md'
            ? cm.sp('mb', 4)
            : cm.sp('mb', 6)
        : cm.sp('mb', 0),
    )
  }

  /**
   * The message to render: the selected view, or the general props.
   * @returns The title, description and action nodes.
   */
  content(): { title?: unknown; description?: unknown; action?: unknown } {
    return this.view ?? { title: this.title, description: this.description, action: this.action }
  }

  /**
   * A node value as a template, when the caller passed one.
   * @param value - The prop value.
   * @returns The template, or null for text.
   */
  templateOf(value: unknown): TemplateRef<unknown> | null {
    return isTemplate(value) ? value : null
  }

  /**
   * A node value as text, when the caller passed one.
   * @param value - The prop value.
   * @returns The text, or null for a template.
   */
  textOf(value: unknown): string | null {
    return textOf(value)
  }

  /**
   * Whether the icon badge renders.
   * @returns True when an icon text/template input or a projected icon is present.
   */
  showIcon(): boolean {
    return rendersNode(this.icon) || this.iconProjected()
  }

  /**
   * Whether the description paragraph renders.
   * @returns True when a description content node or a projected description is present.
   */
  showDescription(): boolean {
    return rendersNode(this.content().description) || this.descriptionProjected()
  }

  /**
   * Whether the action renders (React's truthiness check on `content.action`).
   * @returns True when an action content node or a projected action is present.
   */
  showAction(): boolean {
    return rendersNode(this.content().action) || this.actionProjected()
  }

  /**
   * Reads the projected capture points and reconciles the optional wrappers.
   *
   * @param hasContent - Reads whether a slot has content.
   */
  reconcile(hasContent: SlotReader): void {
    const icon = this.iconEl?.nativeElement
    if (icon) this.iconProjected.set(hasContent(icon))
    const heading = this.headingEl?.nativeElement
    const description = this.descriptionEl?.nativeElement
    if (description) this.descriptionProjected.set(hasContent(description))
    const action = this.actionEl?.nativeElement
    if (action) this.actionProjected.set(hasContent(action))

    const hasTitle = rendersNode(this.content().title) || (heading ? hasContent(heading) : false)
    const hasLegacy =
      Boolean(this.view) ||
      this.showIcon() ||
      hasTitle ||
      this.showDescription() ||
      this.showAction()
    const host = this.hostRef.nativeElement
    const hasDefaultChildren = Array.from(host.childNodes).some((node) => {
      if (node === icon || node === heading || node === description || node === action) return false
      if (node.nodeType === Node.COMMENT_NODE) return false
      if (node.nodeType === Node.TEXT_NODE) return (node.textContent ?? '').length > 0
      return true
    })
    const showLegacy = hasLegacy || !hasDefaultChildren

    setElementPresent(icon, showLegacy && this.showIcon())
    setElementPresent(heading, showLegacy)
    setElementPresent(description, showLegacy && this.showDescription())
    // React renders `{content.action}` bare: the action's content stands in the capture
    // point's place and the point itself leaves the page.
    if (action) {
      placeContentBefore(action, action)
      setElementPresent(action, false)
    }
  }
}
