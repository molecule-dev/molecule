/**
 * PageHeader component (React parity): page title area with breadcrumbs,
 * description and actions.
 *
 * @module
 */

import { Component, ElementRef, inject, signal, ViewChild } from '@angular/core'

import {
  Link,
  MolPlacement,
  placeContent,
  setElementPresent,
  type SlotReader,
  usePlacement,
  useTranslation,
} from '@molecule/app-angular'
import type { UIClassMap } from '@molecule/app-ui'
import { getClassMap } from '@molecule/app-ui'

import { type HasElement, hostElement } from '../utilities/element.js'
import { asTemplate, nodeText } from '../utilities/node-value.js'
import { styleText } from '../utilities/style.js'
import { MolTemplateOutlet } from './template-outlet.directive.js'

/** One breadcrumb entry. */
interface Breadcrumb {
  /** The visible label. */
  label: string
  /** Link target; without it the crumb renders as a span. */
  href?: string
}

/**
 * PageHeader component.
 *
 * The host is the root `<div>` (`div[mol-page-header]`), exactly React's
 * root. `actions` is a node-valued prop, projected as `[slot=actions]`; its
 * wrapper `<div>` renders only when the slot carries nodes (React's
 * `{actions ? <div>…</div> : null}`), implemented by detaching the wrapper
 * from the DOM — the projected nodes need an always-mounted capture point.
 */
@Component({
  selector: 'div[mol-page-header]',
  standalone: true,
  hostDirectives: [MolPlacement],
  imports: [Link, MolTemplateOutlet],
  inputs: [
    'children',
    'title',
    'description',
    'actions',
    'breadcrumbs',
    'className',
    'style',
    'testId',
    'automationId',
  ],
  host: {
    // `title` is this component's heading, which React renders as text; Angular would also keep a
    // static `title="…"` on the host, where the browser shows it as a tooltip.
    '[attr.title]': 'null',
    '[class]': 'classes()',
    '[style]': 'hostStyle()',
    '[attr.data-testid]': 'testId',
    '[attr.data-mol-id]': 'automationId',
  },
  template: `@if (breadcrumbs && breadcrumbs.length > 0) {
      <nav [class]="cm().pageHeaderBreadcrumbs" [attr.aria-label]="breadcrumbLabel()">
        @for (crumb of breadcrumbs; track $index) {
          @if ($index > 0) {
            <span [class]="cm().pageHeaderBreadcrumbSeparator" aria-hidden="true">/</span>
          }
          @if (crumb.href) {
            <a [molLink]="crumb.href" [class]="cm().pageHeaderBreadcrumbItem">{{ crumb.label }}</a>
          } @else {
            <span [class]="cm().pageHeaderBreadcrumbItem">{{ crumb.label }}</span>
          }
        }
      </nav>
    }
    <div #headingRow [class]="cm().flex({ justify: 'between', align: 'center' })">
      <div #headingText>
        <h1 #heading [class]="cm().pageHeaderTitle">{{ title }}</h1>
        @if (description) {
          <p [class]="cm().pageHeaderDescription">{{ description }}</p>
        }
      </div>
      <div #actionsSlot [class]="cm().pageHeaderActions">
        <ng-content select="[slot=actions]">
          @if (composed()) {
            <ng-container [molTemplateOutlet]="asTemplate(actions)"></ng-container
            >{{ nodeText(actions) }}
          }
        </ng-content>
      </div>
    </div>
    <span #bodySlot
      ><ng-content>
        @if (children != null) {
          <ng-container [molTemplateOutlet]="asTemplate(children)"></ng-container
          >{{ nodeText(children) }}
        }
      </ng-content></span
    >`,
})
export class PageHeader implements HasElement<HTMLDivElement> {
  /** Content supplied as an input when the consumer projects no children. */
  children?: unknown
  /** Whether the caller supplied body content alongside the legacy regions. */
  readonly composed = signal(false)
  /** Page title. */
  title?: string
  /** Actions supplied as a node-valued input. */
  actions?: unknown
  /** Resolves template-valued actions. */
  readonly asTemplate = asTemplate
  /** Renders text-valued actions. */
  readonly nodeText = nodeText
  /** Page description. */
  description?: string
  /** Breadcrumb trail (empty or absent renders no nav). */
  breadcrumbs?: Breadcrumb[]
  /** Extra classes. */
  className?: string
  /** Inline style object (React camelCase). */
  style?: Record<string, unknown>
  /** `data-testid`. */
  testId?: string
  /** `data-mol-id` automation id. */
  automationId?: string

  /** The actions wrapper (always in the template; detached when unused). */
  @ViewChild('actionsSlot') actionsSlot?: ElementRef<HTMLDivElement>
  /** Title and actions row, detached when its legacy regions are empty. */
  @ViewChild('headingRow') headingRow?: ElementRef<HTMLDivElement>
  /** The legacy title and description group. */
  @ViewChild('headingText') headingText?: ElementRef<HTMLDivElement>
  /** The legacy title element. */
  @ViewChild('heading') heading?: ElementRef<HTMLHeadingElement>
  /** Composed content projected after the legacy regions. */
  @ViewChild('bodySlot') bodySlot?: ElementRef<HTMLSpanElement>

  /**
   * Reactive translation, read in the injection context. Its `t` reads the
   * locale, so the view re-renders the label on a locale switch (the static `t`
   * does not).
   */
  private readonly i18n = useTranslation()

  private readonly host: ElementRef<HTMLDivElement> = inject(ElementRef)
  /** The element a caller's ref receives: the host `<div>`. */
  readonly element = hostElement(this.host)
  private hasActions = false

  /** Applies React's `{actions ? <div>…</div> : null}`. */
  constructor() {
    usePlacement((hasContent) => this.syncActions(hasContent))
  }

  /**
   * The current class map.
   * @returns The UIClassMap.
   */
  cm(): UIClassMap {
    return getClassMap()
  }

  /**
   * Computes the root class list.
   * @returns The class string.
   */
  classes(): string {
    return this.cm().cn(this.cm().pageHeader, this.className)
  }

  /**
   * The breadcrumb nav's accessible label.
   * @returns The label text.
   */
  breadcrumbLabel(): string {
    return this.i18n.t('ui.pageHeader.breadcrumbs', undefined, { defaultValue: 'Breadcrumb' })
  }

  /**
   * Serializes the inline style.
   * @returns The style attribute text.
   */
  hostStyle(): string | null {
    return styleText(this.style)
  }

  /**
   * Applies React's `{actions ? <div>…</div> : null}`.
   *
   * @param hasContent - Reads whether a slot has content.
   */
  private syncActions(hasContent: SlotReader): void {
    this.hasActions = hasContent(this.actionsSlot?.nativeElement)
    setElementPresent(this.actionsSlot?.nativeElement, this.hasActions)
    const body = this.bodySlot?.nativeElement
    const composed = this.children != null || hasContent(body)
    this.composed.set(composed)
    const showHeading = this.title != null || !composed
    const showText = showHeading || !!this.description
    setElementPresent(this.heading?.nativeElement, showHeading)
    setElementPresent(this.headingText?.nativeElement, showText)
    setElementPresent(this.headingRow?.nativeElement, showText || this.hasActions)
    setElementPresent(body, false)
    placeContent(body, this.host.nativeElement)
  }
}
