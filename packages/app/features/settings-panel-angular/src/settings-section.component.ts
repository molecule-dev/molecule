/**
 * Custom section in a settings panel.
 *
 * @module
 */

import { NgTemplateOutlet } from '@angular/common'
import { Component, EventEmitter, type OnInit, Output, signal } from '@angular/core'

import type { UIClassMap } from '@molecule/app-ui'
import { getClassMap } from '@molecule/app-ui'
import { Flex, Icon } from '@molecule/app-ui-angular'

import {
  coerceOptionalBoolean,
  nextSectionIds,
  sectionRootClass,
  sectionToggleButtonClass,
} from './section-chrome.js'
import type { SettingsSectionProps } from './types.js'

export type { SettingsSectionCollapsibleProps, SettingsSectionProps } from './types.js'

/**
 * Displays a visually distinct settings section (bordered rounded card by default)
 * with optional expand/collapse behavior and a collapsed summary line.
 */
@Component({
  selector: 'section[mol-settings-section]',
  standalone: true,
  imports: [Flex, Icon, NgTemplateOutlet],
  inputs: [
    'title',
    'headingId',
    'description',
    'className',
    'dataMolId',
    'variant',
    'collapsible',
    'defaultOpen',
    'open',
    'onOpenChange',
    'summary',
  ],
  outputs: ['openChange'],
  host: {
    '[attr.title]': 'null',
    '[class]': 'rootClass()',
    '[attr.aria-labelledby]': 'ariaLabelledBy()',
    '[attr.data-mol-id]': 'dataMolId ?? null',
  },
  // prettier-ignore
  template: `<ng-template #bodyTpl>@if (description) {<p [class]="cm().cn(cm().textSize('sm'), cm().textMuted, cm().sp('mb', 3))">{{ description }}</p>}<ng-content></ng-content></ng-template
    >@if (title) {@if (canCollapse()) {<div mol-flex [align]="'center'" [justify]="'between'" [gap]="'sm'"
      ><button
        type="button"
        (click)="handleToggle()"
        [attr.aria-expanded]="isOpen() ? 'true' : 'false'"
        [attr.aria-controls]="contentId"
        [attr.data-mol-id]="dataMolId ? dataMolId + '-toggle' : null"
        [class]="toggleButtonClass()"
      ><h3 [attr.id]="resolvedHeadingId() ?? null" [class]="cm().cn(cm().sectionHeading, cm().minW(0))">{{ title }}</h3
        ><svg
          mol-icon-root
          [name]="isOpen() ? 'chevron-down' : 'chevron-right'"
          [size]="16"
          [ariaHidden]="true"
          [className]="cm().cn(cm().sp('ml', 'auto'), cm().shrink0, cm().textMuted)"
        ></svg></button
      ></div>} @else {<h3
        [attr.id]="resolvedHeadingId() ?? null"
        [class]="cm().cn(cm().sectionHeading, cm().sp('mb', 3))"
      >{{ title }}</h3>}}@if (canCollapse() && !isOpen() && summary) {<div
      [class]="cm().cn(cm().textSize('sm'), cm().textMuted, cm().sp('mt', 1.5))"
    >{{ summary }}</div>}@if (canCollapse()) {<div
      [id]="contentId"
      role="region"
      [attr.aria-labelledby]="resolvedHeadingId() ?? null"
      [attr.aria-hidden]="!isOpen() ? 'true' : null"
      [class]="cm().sp('mt', 3)"
      [style.display]="isOpen() ? null : 'none'"
    ><ng-container [ngTemplateOutlet]="bodyTpl"></ng-container></div>} @else {<ng-container [ngTemplateOutlet]="bodyTpl"></ng-container>}`,
})
export class SettingsSection implements OnInit, SettingsSectionProps {
  /** Optional heading for the section. */
  title?: string
  /** Optional id for the heading element; also wired as `aria-labelledby` on the section. */
  headingId?: string
  /** Optional description above the projected content. */
  description?: string
  /** Additional classes on the section root. */
  className?: string
  /** Optional value for the section's `data-mol-id` attribute. */
  dataMolId?: string
  /** Visual framing: bordered rounded card (`'card'`, default) or unboxed (`'plain'`). */
  variant?: 'card' | 'plain' = 'card'
  /** Called when the user toggles a collapsible section. */
  onOpenChange?: (open: boolean) => void
  /** Optional one-line muted state summary shown under the header while collapsed. */
  summary?: string

  /** Emits whenever the user toggles a collapsible section (Angular event counterpart of `onOpenChange`). */
  @Output() readonly openChange = new EventEmitter<boolean>()

  private collapsibleValue = false
  private defaultOpenValue = true
  private controlledOpen?: boolean
  private initialized = false
  private readonly internalOpen = signal(true)

  /** Generated fallback heading id and region id for this instance. */
  private readonly ids = nextSectionIds()
  /** Region id referenced by `aria-controls` on the toggle button. */
  protected readonly contentId = this.ids.contentId

  /** Render the section heading as an expand/collapse toggle. Defaults to `false`. */
  get collapsible(): boolean {
    return this.collapsibleValue
  }

  /**
   * Sets whether the section is collapsible (accepts bare boolean attributes).
   * @param value - Boolean or bare attribute value.
   */
  set collapsible(value: boolean | '' | undefined) {
    this.collapsibleValue = Boolean(coerceOptionalBoolean(value))
  }

  /** Initial expanded state when `collapsible` is `true` and uncontrolled. Defaults to `true`. */
  get defaultOpen(): boolean {
    return this.defaultOpenValue
  }

  /**
   * Sets the initial uncontrolled open state.
   * @param value - Boolean or bare attribute value.
   */
  set defaultOpen(value: boolean | '' | undefined) {
    const coerced = coerceOptionalBoolean(value)
    this.defaultOpenValue = coerced ?? true
    if (!this.initialized) this.internalOpen.set(this.defaultOpenValue)
  }

  /** Controlled expanded state when `collapsible` is `true`. */
  get open(): boolean | undefined {
    return this.controlledOpen
  }

  /**
   * Sets the controlled expanded state.
   * @param value - Boolean, bare attribute value, or `undefined` for uncontrolled mode.
   */
  set open(value: boolean | '' | undefined) {
    this.controlledOpen = coerceOptionalBoolean(value)
  }

  /** Seeds uncontrolled open state from `defaultOpen` once initial inputs are bound. */
  ngOnInit(): void {
    this.initialized = true
    this.internalOpen.set(this.defaultOpenValue)
  }

  /**
   * Reads the currently bonded ClassMap.
   * @returns The active UIClassMap.
   */
  protected cm(): UIClassMap {
    return getClassMap()
  }

  /**
   * Computes the root `<section>` class list.
   * @returns The root class string, or `null` when empty.
   */
  protected rootClass(): string | null {
    return sectionRootClass(this.cm(), this.variant ?? 'card', this.className) || null
  }

  /**
   * Resolves the heading id (explicit `headingId` or generated fallback when `title` is present).
   * @returns The heading id, or `undefined` when untitled.
   */
  protected resolvedHeadingId(): string | undefined {
    return this.headingId ?? (this.title ? this.ids.headingId : undefined)
  }

  /**
   * Computes `aria-labelledby` for the root `<section>`.
   * @returns The heading id when titled, else `null`.
   */
  protected ariaLabelledBy(): string | null {
    const id = this.resolvedHeadingId()
    return this.title && id ? id : null
  }

  /**
   * Whether the section renders collapsible chrome.
   * @returns True when `collapsible` and `title` are both truthy.
   */
  protected canCollapse(): boolean {
    return this.collapsibleValue && Boolean(this.title)
  }

  /**
   * Whether the section body is currently expanded.
   * @returns True when expanded or non-collapsible.
   */
  protected isOpen(): boolean {
    return this.collapsibleValue ? (this.controlledOpen ?? this.internalOpen()) : true
  }

  /**
   * Toggles the expanded state and notifies `onOpenChange` / `openChange`.
   */
  protected handleToggle(): void {
    const next = !this.isOpen()
    if (this.controlledOpen === undefined) this.internalOpen.set(next)
    this.onOpenChange?.(next)
    this.openChange.emit(next)
  }

  /**
   * Classes for the collapsible header toggle button.
   * @returns Button class string.
   */
  protected toggleButtonClass(): string {
    return sectionToggleButtonClass(this.cm())
  }
}
