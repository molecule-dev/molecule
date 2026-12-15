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
  inputs: ['title', 'description', 'className', 'dataMolId'],
  host: {
    '[class]': "cm.cn(cm.sp('mb', 4), className)",
    '[attr.data-mol-id]': 'dataMolId',
  },
  template: `@if (title) {
      <h3 [class]="cm.cn(cm.sectionHeading, cm.sp('mb', 3))">{{ title }}</h3>
    }
    @if (description) {
      <p [class]="cm.cn(cm.textSize('sm'), cm.textMuted, cm.sp('mb', 3))">{{ description }}</p>
    }
    <ng-content></ng-content>`,
})
export class SettingsSection implements SettingsSectionProps {
  /** Optional heading for the section. */
  title?: string
  /** Optional description above the projected content. */
  description?: string
  /** Additional classes on the section root. */
  className?: string
  /** Optional value for the section's `data-mol-id` attribute. */
  dataMolId?: string

  /** The bonded ClassMap. */
  protected readonly cm = getClassMap()
}
