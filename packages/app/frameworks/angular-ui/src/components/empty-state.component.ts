/**
 * EmptyState component (React parity).
 *
 * @module
 */

import { Component, ElementRef, inject, signal, ViewChild } from '@angular/core'

import {
  MolPlacement,
  placeContent,
  setElementPresent,
  type SlotReader,
  usePlacement,
} from '@molecule/app-angular'
import type { UIClassMap } from '@molecule/app-ui'
import { getClassMap } from '@molecule/app-ui'

import { type HasElement, hostElement } from '../utilities/element.js'
import { asTemplate, nodeText } from '../utilities/node-value.js'
import { styleText } from '../utilities/style.js'
import { MolTemplateOutlet } from './template-outlet.directive.js'

/**
 * EmptyState component.
 *
 * Shown when a list or section has no data: an optional icon badge, a title,
 * a description, and an optional action slot. React renders the icon/action
 * wrapper divs only when those node props exist; here the wrappers always
 * exist as projection capture points and are taken out of the DOM when empty
 * (`setElementPresent`).
 */
@Component({
  selector: 'div[mol-empty-state]',
  standalone: true,
  imports: [MolTemplateOutlet],
  hostDirectives: [MolPlacement],
  inputs: [
    'children',
    'icon',
    'title',
    'description',
    'action',
    'className',
    'style',
    'testId',
    'dataTestId: data-testid',
    'automationId',
    'dataMolId: data-mol-id',
    'disabled',
  ],
  host: {
    // `title` is this component's heading, which React renders as text; Angular would also keep a
    // static `title="…"` on the host, where the browser shows it as a tooltip.
    '[attr.title]': 'null',
    '[attr.disabled]': 'null',
    '[class]': 'classes()',
    '[style]': 'hostStyle()',
    '[attr.data-testid]': 'resolvedTestId()',
    '[attr.data-mol-id]': 'resolvedMolId()',
  },
  template: `<div [class]="cm().emptyStateIcon" #iconSlot>
      <ng-content select="[slot=icon]">
        @if (composed()) {
          <ng-container [molTemplateOutlet]="asTemplate(icon)"></ng-container>{{ nodeText(icon) }}
        }
      </ng-content>
    </div>
    <h2 #heading [class]="cm().emptyStateTitle">{{ title }}</h2>
    @if (description) {
      <p [class]="cm().emptyStateDescription">{{ description }}</p>
    }
    <div [class]="cm().emptyStateAction" #actionSlot>
      <ng-content select="[slot=action]">
        @if (composed()) {
          <ng-container [molTemplateOutlet]="asTemplate(action)"></ng-container
          >{{ nodeText(action) }}
        }
      </ng-content>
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
export class EmptyState implements HasElement<HTMLDivElement> {
  /** Content supplied as an input when the consumer projects no children. */
  children?: unknown
  /** Whether the caller supplied body content alongside the legacy regions. */
  readonly composed = signal(false)
  /** Resolves template-valued icon and action inputs. */
  readonly asTemplate = asTemplate
  /** Renders a text-valued icon or action. */
  readonly nodeText = nodeText
  /** An `icon` node prop (TemplateRef), when passed as a prop instead of a slot. */
  icon?: unknown
  /** Heading text. */
  title?: string
  /** Description text. */
  description?: string
  /** An `action` node prop (TemplateRef), when passed as a prop instead of a slot. */
  action?: unknown
  /** Extra classes. */
  className?: string
  /** Inline style object (React camelCase). */
  style?: Record<string, unknown>
  /** `data-testid`. */
  testId?: string
  /** Raw `data-testid` host attribute (`testId` takes precedence). */
  dataTestId?: string
  /** `data-mol-id`. */
  automationId?: string
  /** Raw `data-mol-id` host attribute (`automationId` takes precedence). */
  dataMolId?: string
  /** Ignored on non-control containers (`BaseProps`). */
  disabled?: boolean

  /** The icon wrapper (detached unless the slot captured nodes). */
  @ViewChild('iconSlot') iconSlot?: ElementRef<HTMLDivElement>
  /** The action wrapper. */
  @ViewChild('actionSlot') actionSlot?: ElementRef<HTMLDivElement>
  /** Composed content projected after the legacy regions. */
  @ViewChild('bodySlot') bodySlot?: ElementRef<HTMLSpanElement>
  /** Legacy heading preserved when composition is unused. */
  @ViewChild('heading') heading?: ElementRef<HTMLHeadingElement>

  private hasIcon = false
  private hasAction = false
  private readonly initialTestId: string | undefined
  private readonly initialMolId: string | undefined

  private readonly host: ElementRef<HTMLDivElement> = inject(ElementRef)
  /** The element a caller's ref receives: the host `<div>`. */
  readonly element = hostElement(this.host)

  /** Detaches the icon and action wrappers React would not render. */
  constructor() {
    this.initialTestId = this.host.nativeElement.getAttribute('data-testid') ?? undefined
    this.initialMolId = this.host.nativeElement.getAttribute('data-mol-id') ?? undefined
    usePlacement((hasContent) => this.syncWrappers(hasContent))
  }

  /**
   * The current class map.
   * @returns The UIClassMap.
   */
  cm(): UIClassMap {
    return getClassMap()
  }

  /**
   * Computes the class list.
   * @returns The class string.
   */
  classes(): string {
    return this.cm().cn(this.cm().emptyState, this.className)
  }

  /**
   * Computes the `data-testid` attribute (`testId` wins over raw `data-testid`).
   * @returns The attribute value.
   */
  resolvedTestId(): string | undefined {
    return this.testId ?? this.dataTestId ?? this.initialTestId
  }

  /**
   * Computes the `data-mol-id` attribute (`automationId` wins over raw `data-mol-id`).
   * @returns The attribute value.
   */
  resolvedMolId(): string | undefined {
    return this.automationId ?? this.dataMolId ?? this.initialMolId
  }

  /**
   * Serializes the inline style.
   * @returns The style attribute text.
   */
  hostStyle(): string | null {
    return styleText(this.style)
  }

  /**
   * Applies React's `{icon && <div>…}` / `{action && <div>…}` conditions.
   *
   * @param hasContent - Reads whether a slot has content.
   */
  private syncWrappers(hasContent: SlotReader): void {
    const body = this.bodySlot?.nativeElement
    const composed = this.children != null || hasContent(body)
    this.composed.set(composed)
    setElementPresent(this.heading?.nativeElement, this.title != null || !composed)
    setElementPresent(body, false)
    placeContent(body, this.host.nativeElement)
    this.hasIcon =
      this.icon !== undefined && this.icon !== null
        ? true
        : hasContent(this.iconSlot?.nativeElement)
    this.hasAction =
      this.action !== undefined && this.action !== null
        ? true
        : hasContent(this.actionSlot?.nativeElement)
    setElementPresent(this.iconSlot?.nativeElement, this.hasIcon)
    setElementPresent(this.actionSlot?.nativeElement, this.hasAction)
  }
}
