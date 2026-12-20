/**
 * Shared visual framing, collapsible state, and header/body layout chrome for
 * `@molecule/app-settings-panel-angular` sections.
 *
 * @module
 */

import { NgTemplateOutlet } from '@angular/common'
import {
  Component,
  ElementRef,
  EventEmitter,
  inject,
  Output,
  signal,
  TemplateRef,
  ViewChild,
} from '@angular/core'

import {
  MolPlacement,
  placeContent,
  placeContentBefore,
  setElementPresent,
  type SlotReader,
  usePlacement,
} from '@molecule/app-angular'
import type { UIClassMap } from '@molecule/app-ui'
import { getClassMap } from '@molecule/app-ui'
import { Flex, Icon } from '@molecule/app-ui-angular'

let nextSectionId = 0

/**
 * Generates a unique heading/content id pair for one settings section instance.
 *
 * @returns Unique `headingId` and `contentId` strings.
 */
export function nextSectionIds(): { headingId: string; contentId: string } {
  const id = ++nextSectionId
  return {
    headingId: `mol-settings-section-${id}-heading`,
    contentId: `mol-settings-section-${id}-content`,
  }
}

/**
 * Coerces an optional Angular boolean input, treating a bare HTML attribute
 * (`""`) as `true` while preserving `undefined`.
 *
 * @param value - Raw input value.
 * @returns Normalized boolean or `undefined`.
 */
export function coerceOptionalBoolean(value: boolean | '' | undefined): boolean | undefined {
  if (value === undefined) return undefined
  return value === '' ? true : Boolean(value)
}

/**
 * Narrows a node-valued input to a `TemplateRef`.
 *
 * @param value - Input value.
 * @returns The template ref, or `null`.
 */
export function asTemplate(value: unknown): TemplateRef<unknown> | null {
  return value instanceof TemplateRef ? value : null
}

/**
 * Extracts plain text for string/number node-valued inputs.
 *
 * @param value - Input value.
 * @returns Stringified value, or empty string for non-primitive inputs.
 */
export function nodeText(value: unknown): string {
  return typeof value === 'string' || typeof value === 'number' ? String(value) : ''
}

/**
 * Whether a node-valued input carries renderable content (matching React's
 * truthy check for `summary` / `headerAddon`).
 *
 * @param value - Input value.
 * @returns True when the value should render.
 */
export function isGiven(value: unknown): boolean {
  if (value === null || value === undefined || value === false || value === '') return false
  return true
}

/**
 * Computes the root `<section>` class list for a settings section.
 *
 * @param cm - The bonded ClassMap.
 * @param variant - `'card'` (default) or `'plain'`.
 * @param className - Optional caller class names.
 * @returns The combined class string.
 */
export function sectionRootClass(
  cm: UIClassMap,
  variant: 'card' | 'plain' = 'card',
  className?: string,
): string {
  const cardClass =
    variant === 'card'
      ? cm.cn(cm.borderWidth(1), cm.borderColor('border'), cm.cornerRadius('xl'), cm.sp('p', 4))
      : undefined
  return cm.cn(cardClass, className)
}

/**
 * Computes the collapsible section toggle button's class list.
 *
 * @param cm - The bonded ClassMap.
 * @returns The button class string.
 */
export function sectionToggleButtonClass(cm: UIClassMap): string {
  return cm.cn(
    cm.flex({ align: 'center', gap: 'sm' }),
    cm.flex1,
    cm.minW(0),
    cm.sp('px', 2),
    cm.sp('py', 1),
    cm.sp('mx', -2),
    cm.sp('my', -1),
    cm.cornerRadius('lg'),
    cm.bgColor('transparent'),
    cm.borderWidth(0),
    cm.textAlign('left'),
    cm.cursorPointer,
    cm.transition('colors'),
    cm.when({ on: 'hover' }).bgColor('surface-secondary'),
    cm.when({ on: 'focus-visible' }).bgColor('surface-secondary'),
  )
}

/**
 * Encapsulates controlled/uncontrolled collapse state and generated heading/region
 * ids for built-in settings sections that delegate chrome to {@link SettingsSectionFrame}.
 */
export class CollapsibleSectionState {
  /** Generated heading and content region ids for this section instance. */
  readonly ids = nextSectionIds()
  private collapsibleValue = false
  private defaultOpenValue = true
  private controlledOpen?: boolean
  private initialized = false
  private readonly internalOpen = signal(true)

  /** Whether collapse behavior is enabled. */
  get collapsible(): boolean {
    return this.collapsibleValue
  }

  /** Sets whether collapse behavior is enabled. */
  set collapsible(value: boolean | '' | undefined) {
    this.collapsibleValue = Boolean(coerceOptionalBoolean(value))
  }

  /** Initial uncontrolled open state. */
  get defaultOpen(): boolean {
    return this.defaultOpenValue
  }

  /** Sets the initial uncontrolled open state. */
  set defaultOpen(value: boolean | '' | undefined) {
    this.defaultOpenValue = coerceOptionalBoolean(value) ?? true
    if (!this.initialized) this.internalOpen.set(this.defaultOpenValue)
  }

  /** Controlled open state, or `undefined` when uncontrolled. */
  get open(): boolean | undefined {
    return this.controlledOpen
  }

  /** Sets the controlled open state. */
  set open(value: boolean | '' | undefined) {
    this.controlledOpen = coerceOptionalBoolean(value)
  }

  /** Seeds uncontrolled open state from `defaultOpen` during `ngOnInit`. */
  init(): void {
    this.initialized = true
    this.internalOpen.set(this.defaultOpenValue)
  }

  /**
   * Whether the section body is currently expanded.
   * @returns True when expanded or non-collapsible.
   */
  isOpen(): boolean {
    return this.collapsibleValue ? (this.controlledOpen ?? this.internalOpen()) : true
  }

  /**
   * Flips open state (updating internal state only when uncontrolled) and notifies listeners.
   * @param onOpenChange - Optional callback input.
   * @param emitter - Optional Angular `@Output()` emitter.
   */
  toggle(onOpenChange?: (open: boolean) => void, emitter?: EventEmitter<boolean>): void {
    const next = !this.isOpen()
    if (this.controlledOpen === undefined) this.internalOpen.set(next)
    onOpenChange?.(next)
    emitter?.emit(next)
  }
}

/**
 * Shared internal header, collapsed summary, and collapsible region frame used
 * by built-in settings sections whose host element is already `<section>`.
 *
 * Lifts its rendered nodes directly into the host `<section>` so the DOM tree
 * matches React's `<SettingsSection>` with no wrapper element.
 */
@Component({
  selector: 'mol-settings-section-frame',
  standalone: true,
  hostDirectives: [MolPlacement],
  imports: [Flex, Icon, NgTemplateOutlet],
  inputs: [
    'title',
    'headingId',
    'contentId',
    'description',
    'dataMolId',
    'collapsible',
    'isOpen',
    'headerAddon',
    'summary',
  ],
  outputs: ['toggle'],
  // prettier-ignore
  template: `<span #addonCapture><ng-content select="[slot=headerAddon]"></ng-content></span
    ><ng-template #bodyTpl>@if (description) {<p [class]="cm().cn(cm().textSize('sm'), cm().textMuted, cm().sp('mb', 3))">{{ description }}</p>}<ng-content></ng-content></ng-template
    >@if (title) {@if (canCollapse()) {<div #collapseHeader mol-flex [align]="'center'" [justify]="'between'" [gap]="'sm'"
      ><button
        type="button"
        (click)="toggle.emit()"
        [attr.aria-expanded]="isOpen ? 'true' : 'false'"
        [attr.aria-controls]="contentId"
        [attr.data-mol-id]="dataMolId ? dataMolId + '-toggle' : null"
        [class]="toggleButtonClass()"
      ><h3 [attr.id]="headingId ?? null" [class]="cm().cn(cm().sectionHeading, cm().minW(0))">{{ title }}</h3
        ><svg
          mol-icon-root
          [name]="isOpen ? 'chevron-down' : 'chevron-right'"
          [size]="16"
          [ariaHidden]="true"
          [className]="cm().cn(cm().sp('ml', 'auto'), cm().shrink0, cm().textMuted)"
        ></svg></button
      >@if (isGiven(headerAddon)) {<ng-container [ngTemplateOutlet]="asTemplate(headerAddon)"></ng-container>{{ nodeText(headerAddon) }}}</div>} @else {<div
        #staticHeaderFlex
        mol-flex
        [align]="'center'"
        [justify]="'between'"
        [gap]="'sm'"
        [className]="cm().sp('mb', 3)"
      ><h3 [attr.id]="headingId ?? null" [class]="cm().cn(cm().sectionHeading)">{{ title }}</h3
        >@if (isGiven(headerAddon)) {<ng-container [ngTemplateOutlet]="asTemplate(headerAddon)"></ng-container>{{ nodeText(headerAddon) }}}</div><h3
        #staticHeadingOnly
        [attr.id]="headingId ?? null"
        [class]="cm().cn(cm().sectionHeading, cm().sp('mb', 3))"
      >{{ title }}</h3>}}<div
      #summaryBox
      [class]="cm().cn(cm().textSize('sm'), cm().textMuted, cm().sp('mt', 1.5))"
    >{{ summary }}</div>@if (canCollapse()) {<div
      [id]="contentId"
      role="region"
      [attr.aria-labelledby]="headingId ?? null"
      [attr.aria-hidden]="!isOpen ? 'true' : null"
      [class]="cm().sp('mt', 3)"
      [style.display]="isOpen ? null : 'none'"
    ><ng-container [ngTemplateOutlet]="bodyTpl"></ng-container></div>} @else {<ng-container [ngTemplateOutlet]="bodyTpl"></ng-container>}`,
})
export class SettingsSectionFrame {
  /** Optional section heading. */
  title?: string
  /** Resolved heading id (for `<h3>` and region `aria-labelledby`). */
  headingId?: string
  /** Unique content region id for `aria-controls`. */
  contentId = ''
  /** Optional description rendered at the top of the section body. */
  description?: string
  /** Optional `data-mol-id` used to derive `${dataMolId}-toggle`. */
  dataMolId?: string
  /** Whether collapse behavior is enabled. */
  collapsible?: boolean
  /** Current expanded state. */
  isOpen = true
  /** Optional input-valued header addon (in addition to `[slot=headerAddon]`). */
  headerAddon?: unknown
  /** Optional one-line muted summary string shown while collapsed. */
  summary?: string

  /** Emits when the toggle button is clicked. */
  @Output() readonly toggle = new EventEmitter<void>()

  /** Template helpers. */
  protected readonly asTemplate = asTemplate
  protected readonly nodeText = nodeText
  protected readonly isGiven = isGiven

  @ViewChild('addonCapture') private addonCapture?: ElementRef<HTMLSpanElement>
  @ViewChild('collapseHeader', { read: ElementRef })
  private collapseHeader?: ElementRef<HTMLElement>
  @ViewChild('staticHeaderFlex', { read: ElementRef })
  private staticHeaderFlex?: ElementRef<HTMLElement>
  @ViewChild('staticHeadingOnly') private staticHeadingOnly?: ElementRef<HTMLHeadingElement>
  @ViewChild('summaryBox') private summaryBox?: ElementRef<HTMLDivElement>

  private readonly host: ElementRef<HTMLElement> = inject(ElementRef)

  constructor() {
    usePlacement((hasContent) => this.reconcile(hasContent))
  }

  /**
   * Reads the currently bonded ClassMap at render time.
   *
   * @returns The active UIClassMap.
   */
  protected cm(): UIClassMap {
    return getClassMap()
  }

  /**
   * Whether the section renders collapsible chrome.
   *
   * @returns True when `collapsible` and `title` are both truthy.
   */
  protected canCollapse(): boolean {
    return Boolean(this.collapsible) && Boolean(this.title)
  }

  /**
   * Classes for the collapsible header toggle button.
   *
   * @returns Button class string.
   */
  protected toggleButtonClass(): string {
    return sectionToggleButtonClass(this.cm())
  }

  /**
   * Lifts the frame's elements into the enclosing `<section>` and reconciles
   * optional header addon / collapsed summary presence.
   *
   * @param hasContent - Reads whether a capture slot currently holds content.
   */
  private reconcile(hasContent: SlotReader): void {
    const host = this.host.nativeElement
    placeContentBefore(host, host)
    setElementPresent(host, false)

    const addonCapture = this.addonCapture?.nativeElement
    const projectedAddon = hasContent(addonCapture)
    setElementPresent(addonCapture, false)

    const hasAddon = isGiven(this.headerAddon) || projectedAddon
    const collapsing = this.canCollapse()
    if (collapsing) {
      const collapseHeader = this.collapseHeader?.nativeElement
      if (projectedAddon && collapseHeader) placeContent(addonCapture, collapseHeader)
      else placeContent(addonCapture, null)
    } else {
      const staticFlex = this.staticHeaderFlex?.nativeElement
      const staticOnly = this.staticHeadingOnly?.nativeElement
      setElementPresent(staticFlex, hasAddon)
      setElementPresent(staticOnly, !hasAddon)
      if (hasAddon && projectedAddon && staticFlex) placeContent(addonCapture, staticFlex)
      else placeContent(addonCapture, null)
    }

    const showSummary = collapsing && !this.isOpen && Boolean(this.summary)
    setElementPresent(this.summaryBox?.nativeElement, showSummary)
  }
}
