/**
 * LanguagePicker component (React parity): a globe trigger that opens a
 * modal grid of the registered locales.
 *
 * @module
 */

import { Component, ElementRef, inject, signal, TemplateRef, ViewChild } from '@angular/core'

import {
  MolPlacement,
  placeContentBefore,
  setElementPresent,
  setHostRoot,
  usePlacement,
  useTranslation,
} from '@molecule/app-angular'
import type { IconName } from '@molecule/app-icons'
import type { UIClassMap } from '@molecule/app-ui'
import { getClassMap } from '@molecule/app-ui'

import { styleText } from '../utilities/style.js'
import { Icon } from './icon.component.js'
import { Modal } from './modal.component.js'
import { MolTemplateOutlet } from './template-outlet.directive.js'

/**
 * Props for {@link LanguagePicker} (React's `LanguagePickerProps`, in
 * Angular's form).
 *
 * React's `renderTrigger` is a render function receiving the open action;
 * here it is a `TemplateRef<unknown>` whose context carries `open` (also as
 * `$implicit`). Extra `<button>` attributes reach the trigger through the
 * host (React's rest spread).
 */
export interface LanguagePickerProps {
  /** Content of the button that opens the language picker. */
  children?: string | TemplateRef<unknown>
  /** i18n key for the trigger label / aria-label (default `footer.language`). */
  labelKey?: string
  /** Fallback label if the i18n key is missing (default `Language`). */
  labelDefault?: string
  /** i18n key for the modal title (default `languagePicker.modalTitle`). */
  modalTitleKey?: string
  /** Fallback modal title if the i18n key is missing (default `Choose language`). */
  modalTitleDefault?: string
  /** Icon glyph before the current locale name (default `globe`). */
  icon?: IconName
  /** Pixel size for the rendered icon (default 16). */
  iconSize?: number
  /** What the trigger renders: the locale name, its code, or the icon only. */
  display?: 'name' | 'code' | 'icon'
  /** Extra classes appended to the trigger button. */
  className?: string
  /** Inline style object for the trigger button (React camelCase). */
  style?: Record<string, unknown>
  /** `data-testid` for the trigger button. */
  testId?: string
  /** `data-mol-id` for the trigger button (React's `automationId`; default `language-picker-trigger`). */
  automationId?: string
  /** Optional trigger replacement (a node value rendered as a template). */
  renderTrigger?: TemplateRef<unknown>
}

/**
 * LanguagePicker component.
 *
 * React's root is a FRAGMENT (trigger button + locale modal), so everything
 * the host holds renders in front of the host (`placeContentBefore`) and the
 * host itself leaves the page: the rendered tree is React's, with no wrapper
 * element around the trigger. Rest props (`title`,
 * `data-*`, `aria-*`, native event handlers) are spread onto the trigger
 * button in React; here they land on the host and are moved onto it.
 */
@Component({
  selector: 'mol-language-picker',
  standalone: true,
  hostDirectives: [MolPlacement],
  imports: [Icon, Modal, MolTemplateOutlet],
  inputs: [
    'children',
    'labelKey',
    'labelDefault',
    'modalTitleKey',
    'modalTitleDefault',
    'icon',
    'iconSize',
    'display',
    'className',
    'style',
    'testId',
    'automationId',
    'renderTrigger',
  ],
  template: `@if (asTemplate(renderTrigger); as customTrigger) {
      <ng-container
        [molTemplateOutlet]="customTrigger"
        [molTemplateOutletContext]="triggerContext"
      ></ng-container>
    } @else {
      <button
        #trigger
        type="button"
        [attr.data-mol-id]="automationId ?? 'language-picker-trigger'"
        [attr.data-testid]="testId"
        [attr.aria-label]="ariaLabel()"
        (click)="open()"
        [class]="classes()"
        [style]="hostStyle()"
      >
        <ng-content>
          @if (typeof children === 'string') {
            {{ children }}
          } @else if (children) {
            <ng-container [molTemplateOutlet]="children"></ng-container>
          } @else {
            <svg mol-icon-root [name]="icon ?? 'globe'" [size]="iconSize ?? 16"></svg>
            @if (triggerLabel(); as label) {
              <span>{{ label }}</span>
            }
          }
        </ng-content>
      </button>
    }
    <mol-modal
      [open]="isOpen()"
      (close)="isOpen.set(false)"
      [title]="modalTitle()"
      [size]="'lg'"
      data-mol-id="language-picker-modal"
      ><div [class]="cm().languageGrid">
        @for (locale of sortedLocales(); track locale.code) {
          <button
            type="button"
            [attr.data-mol-id]="'language-picker-option-' + locale.code"
            [attr.data-active]="locale.code === currentLocale() ? 'true' : null"
            [attr.aria-pressed]="locale.code === currentLocale() ? 'true' : 'false'"
            (click)="pick(locale.code)"
            [class]="locale.code === currentLocale() ? cm().languageActive : cm().languageOption"
          >
            {{ locale.name }}
          </button>
        }
      </div></mol-modal
    >`,
})
export class LanguagePicker {
  /** Custom trigger content when passed as an input. */
  children?: LanguagePickerProps['children']
  /** i18n key for the trigger label / aria-label (default `footer.language`). */
  labelKey?: LanguagePickerProps['labelKey']
  /** Fallback label if the i18n key is missing (default `Language`). */
  labelDefault?: LanguagePickerProps['labelDefault']
  /** i18n key for the modal title (default `languagePicker.modalTitle`). */
  modalTitleKey?: LanguagePickerProps['modalTitleKey']
  /** Fallback modal title if the i18n key is missing (default `Choose language`). */
  modalTitleDefault?: LanguagePickerProps['modalTitleDefault']
  /** Icon glyph before the current locale name (default `globe`). */
  icon?: LanguagePickerProps['icon']
  /** Pixel size for the rendered icon (default 16). */
  iconSize?: LanguagePickerProps['iconSize']
  /** What the trigger renders: the locale name, its code, or the icon only. */
  display?: LanguagePickerProps['display'] = 'name'
  /** Extra classes appended to the trigger button. */
  className?: LanguagePickerProps['className']
  /** Inline style object for the trigger button (React camelCase). */
  style?: LanguagePickerProps['style']
  /** `data-testid` for the trigger button. */
  testId?: LanguagePickerProps['testId']
  /** `data-mol-id` for the trigger button (React's `automationId`). */
  automationId?: LanguagePickerProps['automationId']
  /** Optional trigger replacement (a node value rendered as a template). */
  renderTrigger?: LanguagePickerProps['renderTrigger']

  /**
   * The context a `renderTrigger` template receives: `open` (also as
   * `$implicit`), React's `renderTrigger(open)` argument.
   */
  readonly triggerContext: Record<string, unknown> = {
    $implicit: (): void => this.open(),
    open: (): void => this.open(),
  }

  /** The default trigger button. */
  @ViewChild('trigger') trigger?: ElementRef<HTMLButtonElement>

  /** Whether the locale modal is open. */
  readonly isOpen = signal(false)

  /**
   * i18n state: locale, locale list and the async setter. Its `t` reads the
   * locale, so the view re-renders the text on a locale switch (the static `t`
   * does not).
   */
  readonly i18n = useTranslation()

  private readonly host: ElementRef<HTMLElement> = inject(ElementRef)
  /**
   * Renders everything the host holds (the trigger, or the caller's
   * `renderTrigger` output, and the locale modal) in front of the host, which
   * leaves the page: React's root is a fragment. What the caller binds on the
   * tag lands on the trigger button, React's `{...rest}` target.
   */
  constructor() {
    usePlacement(() => {
      const host = this.host.nativeElement
      placeContentBefore(host, host)
      setElementPresent(host, false)
      setHostRoot(host, this.trigger?.nativeElement)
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
   * The trigger's accessible label.
   * @returns The label text.
   */
  ariaLabel(): string {
    return this.i18n.t(
      this.labelKey ?? 'footer.language',
      {},
      {
        defaultValue: this.labelDefault ?? 'Language',
      },
    )
  }

  /**
   * The modal title.
   * @returns The title text.
   */
  modalTitle(): string {
    return this.i18n.t(
      this.modalTitleKey ?? 'languagePicker.modalTitle',
      {},
      {
        defaultValue: this.modalTitleDefault ?? 'Choose language',
      },
    )
  }

  /**
   * The trigger's class list.
   * @returns The class string.
   */
  classes(): string {
    return this.cm().cn(this.cm().languagePickerTrigger, this.className)
  }

  /**
   * Serializes the trigger's inline style.
   * @returns The style attribute text.
   */
  hostStyle(): string | null {
    return styleText(this.style)
  }

  /**
   * Narrows a node-valued prop to a TemplateRef.
   *
   * @param value - The prop value.
   * @returns The template, or null.
   */
  asTemplate(value: unknown): TemplateRef<unknown> | null {
    return value instanceof TemplateRef ? value : null
  }

  /**
   * The active locale code.
   * @returns The code.
   */
  currentLocale(): string {
    return this.i18n.locale()
  }

  /**
   * The registered locales, sorted by native name (React sorts a copy).
   * @returns The sorted locales.
   */
  sortedLocales(): { code: string; name: string }[] {
    return [...this.i18n.locales()].sort((a, b) => a.name.localeCompare(b.name))
  }

  /**
   * The trigger's text (React's `display` switch).
   * @returns The text, or null for the icon-only display.
   */
  triggerLabel(): string | null {
    if (this.display === 'icon') return null
    if (this.display === 'code') return this.currentLocale()
    const current = this.sortedLocales().find((locale) => locale.code === this.currentLocale())
    return current?.name ?? this.currentLocale()
  }

  /** Opens the locale modal. */
  open(): void {
    this.isOpen.set(true)
  }

  /**
   * Switches the locale and closes the modal (React's option click).
   * @param code - The locale code.
   */
  async pick(code: string): Promise<void> {
    await this.i18n.setLocale(code)
    this.isOpen.set(false)
  }
}
