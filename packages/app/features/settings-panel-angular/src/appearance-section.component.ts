/**
 * AppearanceSection component (React parity).
 *
 * @module
 */

import {
  type AfterViewInit,
  Component,
  computed,
  effect,
  ElementRef,
  EventEmitter,
  type OnInit,
  Output,
  untracked,
  ViewChild,
} from '@angular/core'

import { useTheme, useTranslation } from '@molecule/app-angular'
import type { UIClassMap } from '@molecule/app-ui'
import { getClassMap } from '@molecule/app-ui'
import { Flex, Switch } from '@molecule/app-ui-angular'

import { ControlledSwitchSync } from './controlled-switch.js'
import {
  CollapsibleSectionState,
  sectionRootClass,
  SettingsSectionFrame,
} from './section-chrome.js'
import type { AppearanceSectionProps } from './types.js'

/**
 * AppearanceSection component.
 *
 * Appearance section — dark-mode toggle wired to the theme bond. The host IS
 * the `<section>` React renders.
 *
 * Apps that expose other appearance knobs (font size, density, etc.) can
 * either add more sub-components to this package or render their own section
 * in line with this one.
 *
 * The `id` / `aria-label` rest props of React's `<Switch>` are host
 * attributes here: the UI `Switch` moves host attributes onto its visible
 * trigger on every check, so the label follows the locale the same way. The
 * controlled `checked` is re-synced by an effect (React re-renders the hidden
 * checkbox's property; see {@link ControlledSwitchSync}).
 */
@Component({
  selector: 'section[mol-settings-appearance]',
  standalone: true,
  imports: [Flex, SettingsSectionFrame, Switch],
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
    [title]="t('settings.appearance', undefined, { defaultValue: 'Appearance' })"
    [headingId]="section.ids.headingId"
    [contentId]="section.ids.contentId"
    [dataMolId]="dataMolId"
    [collapsible]="collapsible"
    [isOpen]="section.isOpen()"
    [summary]="autoSummary()"
    (toggle)="toggleOpen()"
  >
    <div mol-flex [align]="'center'" [justify]="'between'">
      <span [class]="cm.textSize('sm')">{{
        t('settings.darkMode', undefined, { defaultValue: 'Dark mode' })
      }}</span>
      <mol-switch
        #themeSwitch
        id="settings-theme-toggle"
        [attr.aria-label]="t('theme.toggle', undefined, { defaultValue: 'Toggle theme' })"
        [checked]="isDark()"
        (change)="theme.toggleTheme()"
        [size]="'sm'"
      ></mol-switch>
    </div>
    <ng-content></ng-content>
  </mol-settings-section-frame>`,
})
export class AppearanceSection implements OnInit, AfterViewInit, AppearanceSectionProps {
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

  /** The theme bond's state and actions. */
  protected readonly theme = useTheme()

  /** Reactive translation, read in the injection context. */
  protected readonly i18n = useTranslation()

  /** The translation function for the template. */
  protected t = this.i18n.t

  /** Whether the dark mode is on (React's `mode === 'dark'`). */
  protected readonly isDark = computed(() => this.theme.mode() === 'dark')

  /** The bonded ClassMap (styling tokens resolve at render time). */
  protected readonly cm: UIClassMap = getClassMap()

  /** The theme switch's host element (the hidden checkbox lives inside). */
  @ViewChild('themeSwitch', { read: ElementRef }) themeSwitch?: ElementRef<HTMLElement>

  /** The controlled-`checked` sync (created once the host exists). */
  private sync?: ControlledSwitchSync

  /** Re-syncs the switch's hidden checkbox whenever the mode changes. */
  constructor() {
    effect(() => {
      const checked = this.isDark()
      untracked(() => this.runSync(checked))
    })
  }

  /** Seeds uncontrolled open state once initial inputs are bound. */
  ngOnInit(): void {
    this.section.init()
  }

  /** Captures the mount-time attribute state (hooks run on the mount passes). */
  ngAfterViewInit(): void {
    this.runSync(this.isDark())
  }

  /** Computes the root `<section>` class list. */
  protected rootClass(): string | null {
    return sectionRootClass(this.cm, this.variant ?? 'card', this.className) || null
  }

  /** Resolves the collapsed summary (explicit `summary` or current Dark mode/Off state). */
  protected autoSummary(): string {
    return (
      this.summary ??
      (this.isDark()
        ? this.t('settings.darkMode', undefined, { defaultValue: 'Dark mode' })
        : this.t('status.off', undefined, { defaultValue: 'Off' }))
    )
  }

  /** Toggles the collapsible section state. */
  protected toggleOpen(): void {
    this.section.toggle(this.onOpenChange, this.openChange)
  }

  /**
   * Runs the controlled-`checked` sync once the switch host exists.
   * @param checked - The controlled value this render shows.
   */
  private runSync(checked: boolean): void {
    if (!this.sync && this.themeSwitch) {
      this.sync = new ControlledSwitchSync(this.themeSwitch.nativeElement)
    }
    this.sync?.sync(checked)
  }
}
