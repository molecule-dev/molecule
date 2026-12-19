/**
 * ForgotPasswordForm component (React parity).
 *
 * @module
 */

import {
  ChangeDetectorRef,
  Component,
  EventEmitter,
  inject,
  type OnInit,
  Output,
  signal,
} from '@angular/core'

import { Link, usePasswordReset, useTranslation } from '@molecule/app-angular'
import { getClassMap, type UIClassMap } from '@molecule/app-ui'
import { Button, FloatingInput, Icon } from '@molecule/app-ui-angular'

import { resolveAuthError } from './error-message.js'

/** Values passed to {@link ForgotPasswordFormProps.onSubmit}. */
export interface ForgotPasswordFormValues {
  /** Trimmed identifier (email or username depending on `identifierMode`). */
  identifier: string
}

/** Props for {@link ForgotPasswordForm}. */
export interface ForgotPasswordFormProps {
  /** Whether the primary field is an `'email'` (default) or `'username'`. */
  identifierMode?: 'email' | 'username'
  /** Controlled identifier value (for cross-view state). */
  identifier?: string
  /** Initial identifier value when uncontrolled. */
  defaultIdentifier?: string
  /** Called whenever the identifier input changes. */
  onIdentifierChange?: (value: string) => void
  /** Called when the identifier input loses focus. */
  onIdentifierBlur?: () => void
  /** Floating label / placeholder for the identifier input. */
  identifierPlaceholder?: string
  /** Whether the identifier field is natively required. Defaults to `true`. */
  identifierRequired?: boolean
  /** Focus the identifier input on mount. Defaults to `false`. */
  identifierAutoFocus?: boolean
  /** Route for the Back button. Defaults to `'/login'`. */
  backTo?: string
  /** Optional click callback replacing router navigation on the Back button. */
  onBack?: () => void
  /** Whether to show the Back button beside Submit and in the post-submit view. Defaults to `true`. */
  showBack?: boolean
  /** Route for the post-submit Continue button. Defaults to `'/reset-password'`. */
  continueTo?: string
  /** Whether to show the Continue button after submission. Defaults to `true`. */
  showContinue?: boolean
  /** Submit button label. Defaults to `t('common.submit')`. */
  submitLabel?: string
  /** Pending submit button label. Defaults to `t('auth.forgotPassword.submitting')`. */
  submittingLabel?: string
  /** Confirmation text shown once the reset request succeeds. */
  successMessage?: string
  /** Optional DOM id for the identifier input. Defaults to `'forgot-username'` or `'forgot-email'`. */
  identifierId?: string
  /** Disable native browser constraint validation (useful with custom `onSubmit` validation). */
  noValidate?: boolean
  /** Custom error formatter for rejected submissions. */
  formatError?: (error: unknown) => string
  /**
   * Custom submit handler. When omitted, submits through `@molecule/app-angular`'s
   * `usePasswordReset().requestReset({ email: identifier })`.
   */
  onSubmit?: (values: ForgotPasswordFormValues) => Promise<void>
  /** Extra classes merged onto the outer wrapper. */
  className?: string
  /** Optional `data-mol-id` attribute on the outer wrapper. */
  dataMolId?: string
  /**
   * Composable extra fields projected inside the form before the button row
   * (e.g. an alternate backup-email FloatingInput).
   */
  children?: unknown
}

/**
 * Composable Molecule forgot-password form using `FloatingInput`, `Button`,
 * and standard `cm.auth*` layout classes, with a Back button before and after
 * submission so users are never stranded.
 */
@Component({
  selector: 'div[mol-forgot-password-form]',
  standalone: true,
  imports: [Button, FloatingInput, Icon, Link],
  inputs: [
    'identifierMode',
    'identifier',
    'defaultIdentifier',
    'onIdentifierChange',
    'onIdentifierBlur',
    'identifierPlaceholder',
    'identifierRequired',
    'identifierAutoFocus',
    'backTo',
    'onBack',
    'showBack',
    'continueTo',
    'showContinue',
    'submitLabel',
    'submittingLabel',
    'successMessage',
    'identifierId',
    'noValidate',
    'formatError',
    'onSubmit',
    'className',
    'dataMolId',
  ],
  outputs: ['identifierChange', 'identifierBlur', 'back'],
  host: {
    '[class]': 'className ?? null',
    '[attr.data-mol-id]': 'dataMolId ?? "forgot-password-form"',
  },
  template: `@if (submitted()) {
      <p role="status" [class]="cm().authField">{{ resolvedSuccessMessage() }}</p>
      @if (showBackValue() || showContinueValue()) {
        <div [class]="cm().authButtonRow">
          @if (showBackValue()) {
            @if (hasBackHandler()) {
              <button
                mol-button
                type="button"
                [size]="'lg'"
                [color]="'secondary'"
                [className]="cm().authBackButton"
                (click)="handleBack()"
                [attr.aria-label]="backAriaLabel()"
              >
                <svg mol-icon-root [name]="'arrow-left'" [size]="25"></svg>
              </button>
            } @else {
              <a
                [molLink]="backToValue()"
                [class]="backLinkClasses()"
                [attr.aria-label]="backAriaLabel()"
              >
                <svg mol-icon-root [name]="'arrow-left'" [size]="25"></svg>
              </a>
            }
          }
          @if (showContinueValue()) {
            <a [molLink]="continueToValue()" [class]="continueLinkClasses()">
              {{ continueLabel() }}
              <svg
                mol-icon-root
                [name]="'arrow-right'"
                [size]="20"
                [className]="cm().authArrowIcon"
              ></svg>
            </a>
          }
        </div>
      }
    } @else {
      <form [attr.novalidate]="noValidate ? '' : null" (submit)="handleSubmit($event)">
        <div [class]="cm().authField">
          <span
            mol-floating-input
            [id]="resolvedIdentifierId()"
            [name]="identifierMode === 'username' ? 'username' : 'email'"
            [type]="identifierMode === 'username' ? 'text' : 'email'"
            [value]="currentIdentifier()"
            (valueChange)="handleIdentifierChange($event)"
            [onBlur]="handleIdentifierBlur"
            [attr.autocomplete]="identifierMode === 'username' ? 'username' : 'email'"
            [attr.autofocus]="identifierAutoFocus ? '' : null"
            [required]="identifierRequiredValue()"
            [placeholder]="resolvedPlaceholder()"
          ></span>
        </div>
        <ng-content></ng-content>
        <div [class]="cm().authButtonRow">
          @if (showBackValue() && !isBusy()) {
            @if (hasBackHandler()) {
              <button
                mol-button
                type="button"
                [size]="'lg'"
                [color]="'secondary'"
                [className]="cm().authBackButton"
                (click)="handleBack()"
                [attr.aria-label]="backAriaLabel()"
              >
                <svg mol-icon-root [name]="'arrow-left'" [size]="25"></svg>
              </button>
            } @else {
              <a
                [molLink]="backToValue()"
                [class]="backLinkClasses()"
                [attr.aria-label]="backAriaLabel()"
              >
                <svg mol-icon-root [name]="'arrow-left'" [size]="25"></svg>
              </a>
            }
          }
          <button
            mol-button
            type="submit"
            [size]="'lg'"
            [color]="'primary'"
            [className]="submitClasses()"
            [disabled]="isBusy()"
          >
            {{ resolvedSubmitLabel() }}
          </button>
        </div>
        @if (error(); as message) {
          <div [class]="cm().authFormError" role="alert" data-mol-id="forgot-error">
            {{ message }}
          </div>
        }
      </form>
    }`,
})
export class ForgotPasswordForm implements OnInit {
  /** Whether the primary field is `'email'` (default) or `'username'`. */
  identifierMode?: 'email' | 'username' = 'email'
  /** Controlled identifier value. */
  identifier?: string
  /** Initial identifier value when uncontrolled. */
  defaultIdentifier?: string = ''
  /** Called whenever the identifier input changes. */
  onIdentifierChange?: (value: string) => void
  /** Called when the identifier input loses focus. */
  onIdentifierBlur?: () => void
  /** Floating label / placeholder for the identifier input. */
  identifierPlaceholder?: string
  /** Whether the identifier field is natively required. Defaults to `true`. */
  identifierRequired?: boolean = true
  /** Focus the identifier input on mount. */
  identifierAutoFocus?: boolean = false
  /** Route for the Back button. Defaults to `'/login'`. */
  backTo?: string = '/login'
  /** Optional click callback replacing router navigation on the Back button. */
  onBack?: () => void
  /** Whether to show the Back button. Defaults to `true`. */
  showBack?: boolean = true
  /** Route for the post-submit Continue button. Defaults to `'/reset-password'`. */
  continueTo?: string = '/reset-password'
  /** Whether to show the Continue button after submission. Defaults to `true`. */
  showContinue?: boolean = true
  /** Submit button label. */
  submitLabel?: string
  /** Pending submit button label. */
  submittingLabel?: string
  /** Confirmation text shown once the reset request succeeds. */
  successMessage?: string
  /** Optional DOM id for the identifier input. */
  identifierId?: string
  /** Disable native browser constraint validation. */
  noValidate?: boolean = false
  /** Custom error formatter for rejected submissions. */
  formatError?: (error: unknown) => string
  /** Custom submit handler replacing `usePasswordReset().requestReset(...)`. */
  onSubmit?: (values: ForgotPasswordFormValues) => Promise<void>
  /** Extra classes merged onto the outer wrapper. */
  className?: string
  /** Optional `data-mol-id` attribute on the outer wrapper. Defaults to `'forgot-password-form'`. */
  dataMolId?: string = 'forgot-password-form'

  /** Emits whenever the identifier input changes. */
  @Output() readonly identifierChange = new EventEmitter<string>()
  /** Emits when the identifier input loses focus. */
  @Output() readonly identifierBlur = new EventEmitter<void>()
  /** Emits when the Back button is clicked (replaces router link when observed). */
  @Output() readonly back = new EventEmitter<void>()

  protected readonly uncontrolledIdentifier = signal('')
  protected readonly submitting = signal(false)
  protected readonly submitted = signal(false)
  protected readonly error = signal<string | null>(null)

  private readonly i18n = useTranslation()
  private readonly resetHook = usePasswordReset()
  private readonly cdr = inject(ChangeDetectorRef)

  /** Stable blur handler passed to `FloatingInput.onBlur`. */
  protected readonly handleIdentifierBlur = (): void => {
    this.onIdentifierBlur?.()
    this.identifierBlur.emit()
  }

  /** Seeds uncontrolled identifier from `defaultIdentifier` once inputs exist. */
  ngOnInit(): void {
    if (this.defaultIdentifier) {
      this.uncontrolledIdentifier.set(this.defaultIdentifier)
    }
  }

  /**
   * The current class map.
   * @returns The UIClassMap.
   */
  cm(): UIClassMap {
    return getClassMap()
  }

  /**
   * Current identifier value (controlled or uncontrolled).
   * @returns The identifier string.
   */
  currentIdentifier(): string {
    return this.identifier !== undefined ? this.identifier : this.uncontrolledIdentifier()
  }

  /**
   * Handles identifier edits.
   * @param next - Next input value.
   */
  handleIdentifierChange(next: string): void {
    if (this.identifier === undefined) this.uncontrolledIdentifier.set(next)
    this.onIdentifierChange?.(next)
    this.identifierChange.emit(next)
  }

  /**
   * Resolved DOM id for the identifier input.
   * @returns Input id string.
   */
  resolvedIdentifierId(): string {
    return (
      this.identifierId ?? (this.identifierMode === 'username' ? 'forgot-username' : 'forgot-email')
    )
  }

  /**
   * Whether the identifier input is required.
   * @returns True unless `identifierRequired` is `false`.
   */
  identifierRequiredValue(): boolean {
    return this.identifierRequired !== false
  }

  /**
   * Whether the Back control renders.
   * @returns True unless `showBack` is `false`.
   */
  showBackValue(): boolean {
    return this.showBack !== false
  }

  /**
   * Whether the Continue link renders after submission.
   * @returns True unless `showContinue` is `false`.
   */
  showContinueValue(): boolean {
    return this.showContinue !== false
  }

  /**
   * Whether Back uses a callback/output button instead of a router link.
   * @returns True when `onBack` or `(back)` is provided.
   */
  hasBackHandler(): boolean {
    return Boolean(this.onBack || this.back.observed)
  }

  /**
   * Destination route for the Back link.
   * @returns The path string.
   */
  backToValue(): string {
    return this.backTo ?? '/login'
  }

  /**
   * Destination route for the Continue link.
   * @returns The path string.
   */
  continueToValue(): string {
    return this.continueTo ?? '/reset-password'
  }

  /**
   * Whether a submission is currently in flight.
   * @returns True while submitting or requestReset is pending.
   */
  isBusy(): boolean {
    return this.submitting() || this.resetHook.requestStatus === 'pending'
  }

  /**
   * Resolved placeholder/label for the identifier input.
   * @returns Localized label text.
   */
  resolvedPlaceholder(): string {
    return (
      this.identifierPlaceholder ??
      (this.identifierMode === 'username'
        ? this.i18n.t('auth.username', undefined, { defaultValue: 'Username' })
        : this.i18n.t('auth.forgotPassword.email', undefined, { defaultValue: 'Email' }))
    )
  }

  /**
   * Accessible label for the Back control.
   * @returns Localized label text.
   */
  backAriaLabel(): string {
    return this.i18n.t('common.goBack', undefined, { defaultValue: 'Go back' })
  }

  /**
   * Localized label for the Continue link.
   * @returns Localized label text.
   */
  continueLabel(): string {
    return this.i18n.t('common.continue', undefined, { defaultValue: 'Continue' })
  }

  /**
   * Resolved post-submit confirmation message.
   * @returns Localized confirmation text.
   */
  resolvedSuccessMessage(): string {
    return (
      this.successMessage ??
      this.i18n.t('auth.forgotPassword.success', undefined, {
        defaultValue: 'If an account with that email exists, a password reset link has been sent.',
      })
    )
  }

  /**
   * Resolved submit button label.
   * @returns Localized label text.
   */
  resolvedSubmitLabel(): string {
    if (this.isBusy()) {
      return (
        this.submittingLabel ??
        this.i18n.t('auth.forgotPassword.submitting', undefined, { defaultValue: 'Submitting...' })
      )
    }
    return this.submitLabel ?? this.i18n.t('common.submit', undefined, { defaultValue: 'Submit' })
  }

  /**
   * Classes for the Back router link.
   * @returns The class string.
   */
  backLinkClasses(): string {
    const cm = this.cm()
    return cm.cn(cm.button({ variant: 'solid', color: 'secondary', size: 'lg' }), cm.authBackButton)
  }

  /**
   * Classes for the post-submit Continue router link.
   * @returns The class string.
   */
  continueLinkClasses(): string {
    const cm = this.cm()
    return cm.cn(
      cm.button({ variant: 'solid', color: 'primary', size: 'lg' }),
      this.showBackValue() ? cm.authSubmitButton : cm.authLoginSubmitFull,
    )
  }

  /**
   * Extra classes for the submit button.
   * @returns The class string.
   */
  submitClasses(): string {
    const cm = this.cm()
    return this.isBusy() || !this.showBackValue() ? cm.authLoginSubmitFull : cm.authSubmitButton
  }

  /** Handles Back button click. */
  handleBack(): void {
    this.onBack?.()
    this.back.emit()
  }

  /**
   * Handles form submission.
   * @param event - The native submit event.
   */
  async handleSubmit(event: Event): Promise<void> {
    event.preventDefault()
    if (this.isBusy()) return
    this.error.set(null)
    this.submitting.set(true)
    const trimmedIdentifier = this.currentIdentifier().trim()
    try {
      if (this.onSubmit) {
        await this.onSubmit({ identifier: trimmedIdentifier })
      } else {
        await this.resetHook.requestReset({ email: trimmedIdentifier })
      }
      this.submitted.set(true)
    } catch (caught) {
      this.error.set(
        resolveAuthError(
          caught,
          this.i18n.t('auth.forgotPassword.couldNotSendResetLink', undefined, {
            defaultValue: 'Could not send reset link.',
          }),
          this.formatError,
        ),
      )
    } finally {
      this.submitting.set(false)
      this.cdr.markForCheck()
    }
  }
}
