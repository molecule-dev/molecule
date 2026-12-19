/**
 * ResetPasswordForm component (React parity).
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
  ViewChild,
} from '@angular/core'

import {
  Link,
  useLogin,
  useNavigate,
  usePasswordReset,
  useTranslation,
} from '@molecule/app-angular'
import { getClassMap, type UIClassMap } from '@molecule/app-ui'
import { Button, FloatingInput, Icon } from '@molecule/app-ui-angular'

import { isTwoFactorChallengeError, resolveAuthError } from './error-message.js'
import type { TwoFactorDisplayMode } from './login-form.component.js'

/** Values passed to {@link ResetPasswordFormProps.onSubmit}. */
export interface ResetPasswordFormValues {
  /** Trimmed identifier (email or username depending on `identifierMode`). */
  identifier: string
  /** Trimmed one-time password reset token. */
  token: string
  /** New password entered by the user. */
  password: string
  /** Trimmed two-factor or recovery code (empty string when omitted). */
  twoFactorToken: string
}

/** Props for {@link ResetPasswordForm}. */
export interface ResetPasswordFormProps {
  /** Whether the identifier field is an `'email'` (default) or `'username'`. */
  identifierMode?: 'email' | 'username'
  /** Whether to show the identifier input. Defaults to `true`. */
  showIdentifier?: boolean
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
  /** Focus the identifier input on mount. Defaults to `false`. */
  identifierAutoFocus?: boolean
  /** Whether to show the reset token input (hide when supplied via email link). Defaults to `true`. */
  showToken?: boolean
  /** Initial reset token (typically read from `?token=` or `?passwordResetToken=`). */
  initialToken?: string
  /** Floating label / placeholder for the token input. */
  tokenPlaceholder?: string
  /** Floating label / placeholder for the new-password input. */
  passwordPlaceholder?: string
  /** Focus the new-password input on mount. Defaults to `false`. */
  passwordAutoFocus?: boolean
  /** Minimum password length enforced by the input and hint. Defaults to `8`. */
  minPasswordLength?: number
  /** Whether to show the minimum password length hint under the password field. Defaults to `false`. */
  showPasswordHint?: boolean
  /**
   * Two-factor field behavior:
   * - `'progressive'` (default): reveal the field if the server challenges for 2FA.
   * - `'always'`: always show the optional two-factor field upfront.
   * - `'none'`: never render a two-factor field.
   */
  twoFactor?: TwoFactorDisplayMode
  /** Floating label / placeholder for the two-factor input. */
  twoFactorPlaceholder?: string
  /** Maximum characters accepted in the two-factor input (supports recovery codes). */
  twoFactorMaxLength?: number
  /** Route for the Back button. Defaults to `'/login'`. */
  backTo?: string
  /** Optional click callback replacing router navigation on the Back button. */
  onBack?: () => void
  /** Whether to show the Back button beside Submit. Defaults to `true`. */
  showBack?: boolean
  /** Submit button label. Defaults to `t('auth.resetPassword.submit')`. */
  submitLabel?: string
  /** Pending submit button label. Defaults to `t('auth.resetPassword.loggingIn')`. */
  submittingLabel?: string
  /** Confirmation text shown when `redirectTo` is `null` and reset finishes in-place. */
  successMessage?: string
  /** Optional DOM id for the identifier input. Defaults to `'reset-username'` or `'reset-email'`. */
  identifierId?: string
  /** Optional DOM id for the password input. Defaults to `'reset-password'`. */
  passwordId?: string
  /** Optional DOM id for the two-factor input. Defaults to `'reset-two-factor'`. */
  twoFactorId?: string
  /** Disable native browser constraint validation (useful with custom `onSubmit` validation). */
  noValidate?: boolean
  /** Highlight a specific field with `aria-invalid="true"`. */
  invalidField?: 'identifier' | 'password' | 'twoFactor' | ''
  /** Custom error formatter for rejected submissions. */
  formatError?: (error: unknown) => string
  /**
   * Custom submit handler. When omitted, calls `confirmReset` followed by
   * `login` via `@molecule/app-angular`.
   */
  onSubmit?: (values: ResetPasswordFormValues) => Promise<{ twoFactorRequired?: boolean } | void>
  /** Called after password reset succeeds (before optional `redirectTo` navigation). */
  onSuccess?: () => void | Promise<void>
  /**
   * Destination navigated to after successful reset. Defaults to `'/'`; pass
   * `null` to stay on the page and show `successMessage`.
   */
  redirectTo?: string | null
  /** Extra classes merged onto the outer wrapper. */
  className?: string
  /** Optional `data-mol-id` attribute on the outer wrapper. */
  dataMolId?: string
  /** Composable extra fields projected inside the form before the button row. */
  children?: unknown
}

/**
 * Composable Molecule reset-password form using `FloatingInput`, `Button`,
 * and standard `cm.auth*` layout classes, with progressive or always-visible
 * two-factor support and Back navigation.
 */
@Component({
  selector: 'div[mol-reset-password-form]',
  standalone: true,
  imports: [Button, FloatingInput, Icon, Link],
  inputs: [
    'identifierMode',
    'showIdentifier',
    'identifier',
    'defaultIdentifier',
    'onIdentifierChange',
    'onIdentifierBlur',
    'identifierPlaceholder',
    'identifierAutoFocus',
    'showToken',
    'initialToken',
    'tokenPlaceholder',
    'passwordPlaceholder',
    'passwordAutoFocus',
    'minPasswordLength',
    'showPasswordHint',
    'twoFactor',
    'twoFactorPlaceholder',
    'twoFactorMaxLength',
    'backTo',
    'onBack',
    'showBack',
    'submitLabel',
    'submittingLabel',
    'successMessage',
    'identifierId',
    'passwordId',
    'twoFactorId',
    'noValidate',
    'invalidField',
    'formatError',
    'onSubmit',
    'onSuccess',
    'redirectTo',
    'className',
    'dataMolId',
  ],
  outputs: ['identifierChange', 'identifierBlur', 'back', 'success'],
  host: {
    '[class]': 'className ?? null',
    '[attr.data-mol-id]': 'dataMolId ?? "reset-password-form"',
  },
  template: `@if (completed()) {
      <p role="status" [class]="cm().authField">{{ resolvedSuccessMessage() }}</p>
      @if (showBackValue()) {
        <div [class]="cm().authButtonRow">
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
        </div>
      }
    } @else {
      <form [attr.novalidate]="noValidate ? '' : null" (submit)="handleSubmit($event)">
        @if (showIdentifierValue()) {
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
              [required]="true"
              [attr.aria-invalid]="invalidField === 'identifier' ? 'true' : null"
              [placeholder]="resolvedIdentifierPlaceholder()"
            ></span>
          </div>
        }
        @if (showTokenValue()) {
          <div [class]="cm().authField">
            <span
              mol-floating-input
              [id]="'reset-token'"
              [name]="'token'"
              [type]="'text'"
              [value]="token()"
              (valueChange)="token.set($event)"
              [attr.autocomplete]="'one-time-code'"
              [required]="true"
              [placeholder]="resolvedTokenPlaceholder()"
            ></span>
          </div>
        }
        <div [class]="cm().authField">
          <span
            mol-floating-input
            [id]="passwordIdValue()"
            [name]="'password'"
            [type]="'password'"
            [value]="password()"
            (valueChange)="password.set($event)"
            [attr.autocomplete]="'new-password'"
            [attr.autofocus]="passwordAutoFocus ? '' : null"
            [attr.minlength]="minPasswordLengthValue()"
            [attr.aria-describedby]="showPasswordHint ? 'reset-password-hint' : null"
            [required]="true"
            [attr.aria-invalid]="invalidField === 'password' ? 'true' : null"
            [placeholder]="resolvedPasswordPlaceholder()"
          ></span>
          @if (showPasswordHint) {
            <p id="reset-password-hint" [class]="cm().formHint">
              {{ passwordHintText() }}
            </p>
          }
        </div>
        @if (showTwoFactorField()) {
          <div [class]="cm().authField">
            <span
              #twoFactorInput
              mol-floating-input
              [id]="twoFactorIdValue()"
              [name]="'twoFactorToken'"
              [type]="'text'"
              [attr.inputmode]="twoFactorMaxLength && twoFactorMaxLength > 10 ? null : 'numeric'"
              [attr.maxlength]="twoFactorMaxLength ?? null"
              [value]="twoFactorToken()"
              (valueChange)="twoFactorToken.set($event)"
              [attr.autocomplete]="'one-time-code'"
              [required]="isTwoFactorRequired()"
              [attr.aria-invalid]="isTwoFactorInvalid() ? 'true' : null"
              [placeholder]="resolvedTwoFactorPlaceholder()"
            ></span>
          </div>
        }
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
            [color]="'success'"
            [className]="submitClasses()"
            [disabled]="isBusy()"
          >
            {{ resolvedSubmitLabel() }}
          </button>
        </div>
        @if (error(); as message) {
          <div [class]="cm().authFormError" role="alert" data-mol-id="reset-error">
            {{ message }}
          </div>
        }
      </form>
    }`,
})
export class ResetPasswordForm implements OnInit {
  /** Whether the identifier field is `'email'` (default) or `'username'`. */
  identifierMode?: 'email' | 'username' = 'email'
  /** Whether to show the identifier input. Defaults to `true`. */
  showIdentifier?: boolean = true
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
  /** Focus the identifier input on mount. */
  identifierAutoFocus?: boolean = false
  /** Whether to show the reset token input. Defaults to `true`. */
  showToken?: boolean = true
  /** Initial reset token. */
  initialToken?: string = ''
  /** Floating label / placeholder for the token input. */
  tokenPlaceholder?: string
  /** Floating label / placeholder for the new-password input. */
  passwordPlaceholder?: string
  /** Focus the new-password input on mount. */
  passwordAutoFocus?: boolean = false
  /** Minimum password length enforced by the input and hint. Defaults to `8`. */
  minPasswordLength?: number = 8
  /** Whether to show the minimum password length hint under the password field. Defaults to `false`. */
  showPasswordHint?: boolean = false
  /** Two-factor field behavior (`'progressive'` by default). */
  twoFactor?: TwoFactorDisplayMode = 'progressive'
  /** Floating label / placeholder for the two-factor input. */
  twoFactorPlaceholder?: string
  /** Maximum characters accepted in the two-factor input. */
  twoFactorMaxLength?: number
  /** Route for the Back button. Defaults to `'/login'`. */
  backTo?: string = '/login'
  /** Optional click callback replacing router navigation on the Back button. */
  onBack?: () => void
  /** Whether to show the Back button beside Submit. Defaults to `true`. */
  showBack?: boolean = true
  /** Submit button label. */
  submitLabel?: string
  /** Pending submit button label. */
  submittingLabel?: string
  /** Confirmation text shown when `redirectTo` is `null` and reset finishes in-place. */
  successMessage?: string
  /** Optional DOM id for the identifier input. */
  identifierId?: string
  /** Optional DOM id for the password input. Defaults to `'reset-password'`. */
  passwordId?: string = 'reset-password'
  /** Optional DOM id for the two-factor input. Defaults to `'reset-two-factor'`. */
  twoFactorId?: string = 'reset-two-factor'
  /** Disable native browser constraint validation. */
  noValidate?: boolean = false
  /** Highlight a specific field with `aria-invalid="true"`. */
  invalidField?: 'identifier' | 'password' | 'twoFactor' | '' = ''
  /** Custom error formatter for rejected submissions. */
  formatError?: (error: unknown) => string
  /** Custom submit handler replacing `confirmReset` + `login`. */
  onSubmit?: (values: ResetPasswordFormValues) => Promise<{ twoFactorRequired?: boolean } | void>
  /** Called after password reset succeeds (before optional `redirectTo` navigation). */
  onSuccess?: () => void | Promise<void>
  /** Destination navigated to after reset. Defaults to `'/'`; `null` stays in-place. */
  redirectTo?: string | null = '/'
  /** Extra classes merged onto the outer wrapper. */
  className?: string
  /** Optional `data-mol-id` attribute on the outer wrapper. Defaults to `'reset-password-form'`. */
  dataMolId?: string = 'reset-password-form'

  /** Emits whenever the identifier input changes. */
  @Output() readonly identifierChange = new EventEmitter<string>()
  /** Emits when the identifier input loses focus. */
  @Output() readonly identifierBlur = new EventEmitter<void>()
  /** Emits when the Back button is clicked (replaces router link when observed). */
  @Output() readonly back = new EventEmitter<void>()
  /** Emits after password reset succeeds. */
  @Output() readonly success = new EventEmitter<void>()

  @ViewChild('twoFactorInput') twoFactorInput?: FloatingInput

  protected readonly uncontrolledIdentifier = signal('')
  protected readonly token = signal('')
  protected readonly password = signal('')
  protected readonly twoFactorToken = signal('')
  protected readonly twoFactorRequired = signal(false)
  protected readonly submitting = signal(false)
  protected readonly completed = signal(false)
  protected readonly error = signal<string | null>(null)
  protected readonly twoFactorInvalid = signal(false)

  private readonly i18n = useTranslation()
  private readonly navigate = useNavigate()
  private readonly resetHook = usePasswordReset()
  private readonly loginHook = useLogin()
  private readonly cdr = inject(ChangeDetectorRef)

  /** Stable blur handler passed to `FloatingInput.onBlur`. */
  protected readonly handleIdentifierBlur = (): void => {
    this.onIdentifierBlur?.()
    this.identifierBlur.emit()
  }

  /** Seeds uncontrolled identifier and token from initial inputs once set. */
  ngOnInit(): void {
    if (this.defaultIdentifier) {
      this.uncontrolledIdentifier.set(this.defaultIdentifier)
    }
    if (this.initialToken) {
      this.token.set(this.initialToken)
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
      this.identifierId ?? (this.identifierMode === 'username' ? 'reset-username' : 'reset-email')
    )
  }

  /**
   * Resolved DOM id for the password input.
   * @returns Input id string.
   */
  passwordIdValue(): string {
    return this.passwordId ?? 'reset-password'
  }

  /**
   * Resolved DOM id for the two-factor input.
   * @returns Input id string.
   */
  twoFactorIdValue(): string {
    return this.twoFactorId ?? 'reset-two-factor'
  }

  /**
   * Resolved two-factor display mode.
   * @returns `'none' | 'progressive' | 'always'`.
   */
  twoFactorMode(): TwoFactorDisplayMode {
    return this.twoFactor ?? 'progressive'
  }

  /**
   * Whether the identifier input renders.
   * @returns True unless `showIdentifier` is `false`.
   */
  showIdentifierValue(): boolean {
    return this.showIdentifier !== false
  }

  /**
   * Whether the reset token input renders.
   * @returns True unless `showToken` is `false`.
   */
  showTokenValue(): boolean {
    return this.showToken !== false
  }

  /**
   * Resolved minimum password length.
   * @returns Minimum character count (defaults to 8).
   */
  minPasswordLengthValue(): number {
    return this.minPasswordLength ?? 8
  }

  /**
   * Whether the Back control renders.
   * @returns True unless `showBack` is `false`.
   */
  showBackValue(): boolean {
    return this.showBack !== false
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
   * Whether a submission is currently in flight.
   * @returns True while submitting or hooks are pending.
   */
  isBusy(): boolean {
    return (
      this.submitting() ||
      this.resetHook.confirmStatus === 'pending' ||
      this.loginHook.status === 'pending'
    )
  }

  /**
   * Whether the two-factor input is currently visible.
   * @returns True when always shown or revealed progressively.
   */
  showTwoFactorField(): boolean {
    const mode = this.twoFactorMode()
    return mode === 'always' || (mode === 'progressive' && this.twoFactorRequired())
  }

  /**
   * Whether the two-factor input is required.
   * @returns True when revealed in progressive mode.
   */
  isTwoFactorRequired(): boolean {
    return this.twoFactorMode() === 'progressive' && this.twoFactorRequired()
  }

  /**
   * Whether the two-factor input is marked invalid.
   * @returns True when flagged via `invalidField` or a 2FA challenge failure.
   */
  isTwoFactorInvalid(): boolean {
    return this.invalidField === 'twoFactor' || this.twoFactorInvalid()
  }

  /**
   * Resolved placeholder/label for the identifier input.
   * @returns Localized label text.
   */
  resolvedIdentifierPlaceholder(): string {
    return (
      this.identifierPlaceholder ??
      (this.identifierMode === 'username'
        ? this.i18n.t('auth.username', undefined, { defaultValue: 'Username' })
        : this.i18n.t('auth.resetPassword.email', undefined, { defaultValue: 'Email' }))
    )
  }

  /**
   * Resolved placeholder/label for the token input.
   * @returns Localized label text.
   */
  resolvedTokenPlaceholder(): string {
    return (
      this.tokenPlaceholder ??
      this.i18n.t('auth.resetPassword.token', undefined, { defaultValue: 'Password Reset Token' })
    )
  }

  /**
   * Resolved placeholder/label for the password input.
   * @returns Localized label text.
   */
  resolvedPasswordPlaceholder(): string {
    return (
      this.passwordPlaceholder ??
      this.i18n.t('auth.resetPassword.newPassword', undefined, {
        defaultValue: 'Enter New Password',
      })
    )
  }

  /**
   * Resolved minimum password length hint text.
   * @returns Localized hint text.
   */
  passwordHintText(): string {
    const minLength = this.minPasswordLengthValue()
    return this.i18n.t(
      'forms.minLength',
      { minLength },
      { defaultValue: 'Must be at least {{minLength}} characters' },
    )
  }

  /**
   * Resolved placeholder/label for the two-factor input.
   * @returns Localized label text.
   */
  resolvedTwoFactorPlaceholder(): string {
    return (
      this.twoFactorPlaceholder ??
      this.i18n.t('auth.resetPassword.twoFactor', undefined, {
        defaultValue: 'Two-Factor Token (If enabled)',
      })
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
   * Resolved confirmation message shown when `redirectTo` is `null`.
   * @returns Localized message text.
   */
  resolvedSuccessMessage(): string {
    return (
      this.successMessage ??
      this.i18n.t('auth.resetPassword.passwordUpdated', undefined, {
        defaultValue: 'Password updated.',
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
        this.i18n.t('auth.resetPassword.loggingIn', undefined, { defaultValue: 'Logging in...' })
      )
    }
    return (
      this.submitLabel ??
      this.i18n.t('auth.resetPassword.submit', undefined, {
        defaultValue: 'Set password & log in',
      })
    )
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

  /** Focuses the two-factor input once rendered. */
  private focusTwoFactor(): void {
    const el = this.twoFactorInput?.element()
    if (el) {
      el.focus()
      return
    }
    if (typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function') {
      window.requestAnimationFrame(() => this.twoFactorInput?.element()?.focus())
    }
  }

  /**
   * Handles form submission.
   * @param event - The native submit event.
   */
  async handleSubmit(event: Event): Promise<void> {
    event.preventDefault()
    if (this.isBusy()) return
    this.error.set(null)
    this.twoFactorInvalid.set(false)
    this.submitting.set(true)
    const trimmedIdentifier = this.currentIdentifier().trim()
    const trimmedToken = this.token().trim()
    const trimmedCode = this.twoFactorToken().trim()
    const destination = this.redirectTo === undefined ? '/' : this.redirectTo
    try {
      if (this.onSubmit) {
        const result = await this.onSubmit({
          identifier: trimmedIdentifier,
          token: trimmedToken,
          password: this.password(),
          twoFactorToken: trimmedCode,
        })
        if (result?.twoFactorRequired) {
          this.twoFactorRequired.set(true)
          this.twoFactorInvalid.set(true)
          this.error.set(
            this.i18n.t('user.error.tokenRequired', undefined, {
              defaultValue: 'Token is required.',
            }),
          )
          this.cdr.markForCheck()
          this.focusTwoFactor()
          return
        }
      } else {
        await this.resetHook.confirmReset({
          token: trimmedToken,
          password: this.password(),
          ...(trimmedCode ? { twoFactorToken: trimmedCode } : {}),
        })
        if (this.showIdentifierValue() && trimmedIdentifier) {
          const result = await this.loginHook.login({
            email: trimmedIdentifier,
            ...(this.identifierMode === 'username' ? { username: trimmedIdentifier } : {}),
            password: this.password(),
            ...(trimmedCode ? { twoFactorToken: trimmedCode } : {}),
          })
          await this.onSuccess?.()
          this.success.emit()
          if (destination !== null) {
            this.navigate(result?.twoFactorRequired ? this.backToValue() : destination, {
              replace: true,
            })
          } else {
            this.completed.set(true)
          }
          return
        }
      }
      await this.onSuccess?.()
      this.success.emit()
      if (destination !== null) {
        this.navigate(destination, { replace: true })
      } else {
        this.completed.set(true)
      }
    } catch (caught) {
      if (isTwoFactorChallengeError(caught) && this.twoFactorMode() !== 'none') {
        this.twoFactorRequired.set(true)
        this.twoFactorInvalid.set(true)
        this.focusTwoFactor()
      }
      this.error.set(
        resolveAuthError(
          caught,
          this.i18n.t('auth.resetPassword.couldNotReset', undefined, {
            defaultValue: 'Could not reset password.',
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
