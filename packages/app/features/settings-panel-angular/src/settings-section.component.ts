/**
 * Custom section in a settings panel.
 *
 * @module
 */

import { Component } from '@angular/core'

import { getClassMap } from '@molecule/app-ui'

import type { SettingsSectionProps } from './types.js'

/** A native settings section with an optional heading and description. */
@Component({
  selector: 'section[mol-settings-section]',
  standalone: true,
  inputs: ['title', 'headingId', 'description', 'className', 'dataMolId'],
  host: {
    '[class]': 'cm.cn(className)',
    '[attr.aria-labelledby]': 'title && headingId ? headingId : null',
    '[attr.data-mol-id]': 'dataMolId',
  },
  template: `@if (title) {
      <h3 [attr.id]="headingId ?? null" [class]="headingClass()">{{ title }}</h3>
    }
    @if (description) {
      <p [class]="cm.cn(cm.textSize('sm'), cm.textMuted, cm.sp('mb', 3))">{{ description }}</p>
    }
    <ng-content></ng-content>`,
})
export class SettingsSection implements SettingsSectionProps {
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

  /** The bonded ClassMap. */
  protected readonly cm = getClassMap()

  /**
   * Classes for the section heading.
   * @returns The heading class string.
   */
  protected headingClass(): string {
    return this.cm.cn(this.cm.sectionHeading, this.cm.sp('mb', 3))
  }
}
