/**
 * ThisDeviceSection component (React parity).
 *
 * @module
 */

import { Component, computed, EventEmitter, type OnInit, Output } from '@angular/core'

import { useDevice, useTranslation } from '@molecule/app-angular'
import type { UIClassMap } from '@molecule/app-ui'
import { getClassMap } from '@molecule/app-ui'
import { Flex } from '@molecule/app-ui-angular'

import {
  CollapsibleSectionState,
  sectionRootClass,
  SettingsSectionFrame,
} from './section-chrome.js'
import type { ThisDeviceSectionProps } from './types.js'

/**
 * ThisDeviceSection component.
 *
 * "This device" detail strip — OS, browser, online/offline. The host IS the
 * `<section>` React renders.
 *
 * Reads everything from `@molecule/app-device` through the `useDevice` hook
 * (`deviceInfo` and `isOnline()`), so the bonded device provider decides what
 * it shows. No side effects, no app-specific state.
 *
 * The network line's `isOnline()` call is mediated by a `computed` over the
 * i18n notifications (its only change signal), so the provider is read once
 * per render — the same call count React's render records — and again on a
 * locale switch, exactly like a React re-render.
 */
@Component({
  selector: 'section[mol-settings-this-device]',
  standalone: true,
  imports: [Flex, SettingsSectionFrame],
  inputs: [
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
    '[class]': 'rootClass()',
    '[attr.aria-labelledby]': 'section.ids.headingId',
    '[attr.data-mol-id]': 'dataMolId ?? null',
  },
  template: `<mol-settings-section-frame
    [title]="t('settings.thisDevice', undefined, { defaultValue: 'This Device' })"
    [headingId]="section.ids.headingId"
    [contentId]="section.ids.contentId"
    [dataMolId]="dataMolId"
    [collapsible]="collapsible"
    [isOpen]="section.isOpen()"
    [summary]="autoSummary()"
    (toggle)="toggleOpen()"
  >
    <dl [class]="cm.cn(cm.stack(1), cm.textSize('sm'))">
      <div mol-flex [justify]="'between'">
        <dt [class]="cm.textMuted">
          {{ t('settings.platform', undefined, { defaultValue: 'Platform' }) }}
        </dt>
        <dd>{{ platformLabel() }}</dd>
      </div>
      <div mol-flex [justify]="'between'">
        <dt [class]="cm.textMuted">
          {{ t('settings.browser', undefined, { defaultValue: 'Browser' }) }}
        </dt>
        <dd>{{ browserLabel() }}</dd>
      </div>
      <div mol-flex [justify]="'between'">
        <dt [class]="cm.textMuted">
          {{ t('settings.network', undefined, { defaultValue: 'Network' }) }}
        </dt>
        <dd>{{ networkLabel() }}</dd>
      </div>
    </dl>
    <ng-content></ng-content>
  </mol-settings-section-frame>`,
})
export class ThisDeviceSection implements OnInit, ThisDeviceSectionProps {
  /** Additional classes on the section root. */
  className?: string
  /** Optional `data-mol-id` attribute applied to the root section element. */
  dataMolId?: string
  /** Visual framing: bordered rounded card (`'card'`, default) or unboxed (`'plain'`). */
  variant?: 'card' | 'plain' = 'card'
  /** Called when the user toggles a collapsible section. */
  onOpenChange?: (open: boolean) => void
  /** Optional one-line muted state summary shown under the header while collapsed. */
  summary?: string
  /** Emits whenever the user toggles a collapsible section. */
  @Output() readonly openChange = new EventEmitter<boolean>()

  /** Shared collapsible state and generated heading/region ids. */
  protected readonly section = new CollapsibleSectionState()

  /** Render the section heading as an expand/collapse toggle. Defaults to `false`. */
  get collapsible(): boolean {
    return this.section.collapsible
  }

  /**
   * Sets whether the section is collapsible.
   * @param value - Boolean or bare attribute value.
   */
  set collapsible(value: boolean | '' | undefined) {
    this.section.collapsible = value
  }

  /** Initial expanded state when `collapsible` is `true` and uncontrolled. Defaults to `true`. */
  get defaultOpen(): boolean {
    return this.section.defaultOpen
  }

  /**
   * Sets the initial uncontrolled open state.
   * @param value - Boolean or bare attribute value.
   */
  set defaultOpen(value: boolean | '' | undefined) {
    this.section.defaultOpen = value
  }

  /** Controlled expanded state when `collapsible` is `true`. */
  get open(): boolean | undefined {
    return this.section.open
  }

  /**
   * Sets the controlled expanded state.
   * @param value - Boolean, bare attribute value, or `undefined` for uncontrolled mode.
   */
  set open(value: boolean | '' | undefined) {
    this.section.open = value
  }

  /** The bonded device provider's info (read once, like React's memoized hook). */
  protected readonly device = useDevice()

  /** Reactive translation, read in the injection context. */
  protected readonly i18n = useTranslation()

  /** The translation function for the template. */
  protected t = this.i18n.t

  /** The bonded ClassMap (styling tokens resolve at render time). */
  protected readonly cm: UIClassMap = getClassMap()

  /** The OS name, or the localized Unknown fallback. */
  protected readonly platformLabel = computed(() => {
    return (
      this.device.deviceInfo.os.name ||
      this.t('settings.unknown', undefined, { defaultValue: 'Unknown' })
    )
  })

  /** The browser name, or the localized Unknown fallback. */
  protected readonly browserLabel = computed(() => {
    return (
      this.device.deviceInfo.browser.name ||
      this.t('settings.unknown', undefined, { defaultValue: 'Unknown' })
    )
  })

  /**
   * The network line: `isOnline()` runs when this computed first renders and
   * again whenever the locale changes (the t() calls track the i18n
   * notifications), matching React's per-render call exactly.
   */
  protected readonly networkLabel = computed(() => {
    return this.device.isOnline()
      ? this.t('settings.online', undefined, { defaultValue: 'Online' })
      : this.t('settings.offline', undefined, { defaultValue: 'Offline' })
  })

  /** Seeds uncontrolled open state once initial inputs are bound. */
  ngOnInit(): void {
    this.section.init()
  }

  /** Computes the root `<section>` class list. */
  protected rootClass(): string | null {
    return sectionRootClass(this.cm, this.variant ?? 'card', this.className) || null
  }

  /** Resolves the collapsed summary (explicit `summary` or `Platform · Browser · Network`). */
  protected autoSummary(): string {
    if (this.summary !== undefined) return this.summary
    const sep = ` ${String.fromCodePoint(0x00b7)} `
    return `${this.platformLabel()}${sep}${this.browserLabel()}${sep}${this.networkLabel()}`
  }

  /** Toggles the collapsible section state. */
  protected toggleOpen(): void {
    this.section.toggle(this.onOpenChange, this.openChange)
  }
}
