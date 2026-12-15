/**
 * ThemeToggle component (React parity).
 *
 * @module
 */

import { Component, type TemplateRef } from '@angular/core'

import { useTheme, useTranslation } from '@molecule/app-angular'
import type { IconName } from '@molecule/app-icons'
import type { UIClassMap } from '@molecule/app-ui'
import { getClassMap } from '@molecule/app-ui'

import { Icon } from './icon.component.js'
import { MolTemplateOutlet } from './template-outlet.directive.js'

/**
 * Props for {@link ThemeToggle} (React's `ThemeToggleProps`, in Angular's
 * form). Extra `<button>` attributes (`data-*`, `title`, `disabled`, …) land
 * on the host element, exactly React's spread target.
 */
export interface ThemeToggleProps {
  /** Custom trigger content. */
  children?: string | TemplateRef<unknown>
  /** i18n key for the `aria-label` (default `theme.toggle`). */
  ariaLabelKey?: string
  /** Fallback `aria-label` if the i18n key is missing. */
  ariaLabelDefault?: string
  /** Icon name rendered in dark mode (default `moon`). */
  darkIcon?: IconName
  /** Icon name rendered in light mode (default `sun`). */
  lightIcon?: IconName
  /** Pixel size for the rendered icon (default 20). */
  iconSize?: number
  /** Extra classes joined onto the toggle classes. */
  className?: string
  /** `data-testid` for the button. */
  testId?: string
  /** `data-mol-id` automation id (React's `automationId`; default `theme-toggle`). */
  automationId?: string
}

/**
 * ThemeToggle component.
 *
 * Button that flips the wired theme bond between light and dark. The host is
 * the `<button>` itself (`button[mol-theme-toggle]`), matching React's root
 * exactly. Ships React's conventions out of the box: `data-mol-id`,
 * `data-mode`, `aria-pressed` and the `theme.toggle` i18n `aria-label`.
 * Extra attributes (`data-*`, `title`, …) land on the host — React's spread
 * target — and unknown props like `disabled` bind the host attribute
 * directly, so the browser suppresses the click exactly as React does.
 */
@Component({
  selector: 'button[mol-theme-toggle]',
  standalone: true,
  imports: [Icon, MolTemplateOutlet],
  inputs: [
    'children',
    'ariaLabelKey',
    'ariaLabelDefault',
    'darkIcon',
    'lightIcon',
    'iconSize',
    'className',
    'testId',
    'automationId',
  ],
  host: {
    type: 'button',
    '[attr.data-mol-id]': 'molId()',
    '[attr.data-testid]': 'testId',
    '[attr.data-mode]': 'mode()',
    '[attr.aria-pressed]': 'mode() === "dark" ? "true" : "false"',
    '[attr.aria-label]': 'labelText()',
    '[class]': 'classes()',
    '(click)': 'theme.toggleTheme()',
  },
  template: `<ng-content>
    @if (typeof children === 'string') {
      {{ children }}
    } @else if (children) {
      <ng-container [molTemplateOutlet]="children"></ng-container>
    } @else if (mode() === 'dark') {
      <svg mol-icon-root [name]="darkIcon ?? 'moon'" [size]="iconSizePx()"></svg>
    } @else {
      <svg mol-icon-root [name]="lightIcon ?? 'sun'" [size]="iconSizePx()"></svg>
    }
  </ng-content>`,
})
export class ThemeToggle {
  /** Custom trigger content when passed as an input. */
  children?: ThemeToggleProps['children']
  /** i18n key for the `aria-label` (default `theme.toggle`). */
  ariaLabelKey?: ThemeToggleProps['ariaLabelKey']
  /** Fallback `aria-label` if the i18n key is missing. */
  ariaLabelDefault?: ThemeToggleProps['ariaLabelDefault']
  /** Icon name rendered in dark mode (default `moon`). */
  darkIcon?: ThemeToggleProps['darkIcon']
  /** Icon name rendered in light mode (default `sun`). */
  lightIcon?: ThemeToggleProps['lightIcon']
  /** Pixel size for the rendered icon (default 20). */
  iconSize?: ThemeToggleProps['iconSize']
  /** Extra classes joined onto the toggle classes. */
  className?: ThemeToggleProps['className']
  /** `data-testid` for the button. */
  testId?: ThemeToggleProps['testId']
  /** `data-mol-id` automation id (React's `automationId`). */
  automationId?: ThemeToggleProps['automationId']

  /** Theme state and actions, read in the component's injection context. */
  readonly theme = useTheme()

  /**
   * Reactive translation, read in the injection context. Its `t` reads the
   * locale, so the view re-renders the text on a locale switch (the static `t`
   * does not).
   */
  private readonly i18n = useTranslation()

  /**
   * The current theme mode.
   * @returns `'light'` or `'dark'`.
   */
  mode(): 'light' | 'dark' {
    return this.theme.mode()
  }

  /**
   * The localized `aria-label`.
   * @returns The translated label text.
   */
  labelText(): string {
    return this.i18n.t(
      this.ariaLabelKey ?? 'theme.toggle',
      {},
      {
        defaultValue: this.ariaLabelDefault ?? 'Toggle theme',
      },
    )
  }

  /**
   * Computes the toggle class list.
   * @returns The class string.
   */
  classes(): string {
    const cm: UIClassMap = getClassMap()
    return cm.cn(cm.themeToggleButton, this.className)
  }

  /**
   * The `data-mol-id` value (`automationId` wins over the default).
   * @returns The automation id.
   */
  molId(): string {
    return this.automationId ?? 'theme-toggle'
  }

  /**
   * The rendered icon pixel size.
   * @returns The size (default 20 when a later-bound write left it unset).
   */
  iconSizePx(): number {
    return this.iconSize ?? 20
  }
}
