/**
 * LoginForm component (React parity).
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

import { Link, useLogin, useNavigate, useTranslation } from '@molecule/app-angular'
import { getClassMap, type UIClassMap } from '@molecule/app-ui'
import { Button, FloatingInput } from '@molecule/app-ui-angular'

import { isTwoFactorChallengeError, resolveAuthError } from './error-message.js'

/** How the two-factor token field is displayed in auth forms. */
export type TwoFactorDisplayMode = 'none' | 'progressive' | 'always'

/** Values passed to {@link LoginFormProps.onSubmit}. */
export interface LoginFormValues {
  /** Trimmed identifier (email or username depending on `identifierMode`). */
  identifier: string
  /** Entered password. */
  password: string
  /** Trimmed two-factor or recovery code (empty string when omitted). */
  twoFactorToken: string
}

/** Optional outcome returned by a custom {@link LoginFormProps.onSubmit} handler. */
export interface LoginFormResult {
  /** Set `true` when the server requests a two-factor code before completing login. */
  twoFactorRequired?: boolean
}

/** Props for {@link LoginForm}. */
export interface LoginFormProps {
  /** Whether the identifier field is an `'email'` (default) or `'username'`. */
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
  /** Focus the identifier input on mount. Defaults to `false`. */
  identifierAutoFocus?: boolean
  /** Floating label / placeholder for the password input. */
  passwordPlaceholder?: string
  /** Focus the password input on mount (useful when identifier is prefilled). */
  passwordAutoFocus?: boolean
  /**
   * Two-factor field behavior:
   * - `'progressive'` (default): reveal the field when the server challenges with 2FA.
   * - `'always'`: always show the optional two-factor field upfront.
   * - `'none'`: never render a two-factor field.
   */
  twoFactor?: TwoFactorDisplayMode
  /** Floating label / placeholder for the two-factor input. */
  twoFactorPlaceholder?: string
  /** Maximum characters accepted in the two-factor input (supports recovery codes). */
  twoFactorMaxLength?: number
  /** Route for the secondary Sign Up button. Defaults to `'/signup'`. */
  signUpTo?: string
  /** Optional click callback replacing router navigation on the Sign Up button. */
  onSignUp?: () => void
  /** Label for the Sign Up button. Defaults to `t('auth.login.signUp')`. */
  signUpLabel?: string
  /** Whether to show the Sign Up button beside Log In. Defaults to `true`. */
  showSignUp?: boolean
  /** Route for the "Forgot password?" link. Defaults to `'/forgot-password'`. */
  forgotPasswordTo?: string
  /** Optional click callback replacing router navigation on "Forgot password?". */
  onForgotPassword?: () => void
  /** Label for the "Forgot password?" link. Defaults to `t('auth.login.forgotPassword')`. */
  forgotPasswordLabel?: string
  /** Whether to show the "Forgot password?" link under the form. Defaults to `true`. */
  showForgotPassword?: boolean
  /** Submit button label. Defaults to `t('auth.login.logIn')`. */
  submitLabel?: string
  /** Pending submit button label. Defaults to `t('auth.login.loggingIn')`. */
  submittingLabel?: string
  /** Additional condition that disables the submit button. */
  submitDisabled?: boolean
  /** Optional DOM id for the identifier input. Defaults to `'login-username'` or `'login-email'`. */
  identifierId?: string
  /** Optional DOM id for the password input. Defaults to `'login-password'`. */
  passwordId?: string
  /** Optional DOM id for the two-factor input. Defaults to `'login-two-factor'`. */
  twoFactorId?: string
  /** Disable native browser constraint validation (useful with custom `onSubmit` validation). */
  noValidate?: boolean
  /** Highlight a specific field with `aria-invalid="true"`. */
  invalidField?: 'identifier' | 'password' | 'twoFactor' | ''
  /** External error banner (e.g. an OAuth callback failure passed via router state). */
  externalError?: string | null
  /** Custom error formatter for rejected submissions. */
  formatError?: (error: unknown) => string
  /**
   * Custom submit handler. When omitted, submits through `@molecule/app-angular`'s
   * `useLogin()` hook.
   */
  onSubmit?: (values: LoginFormValues) => Promise<LoginFormResult | void>
  /** Called after login succeeds (before optional `redirectTo` navigation). */
  onSuccess?: () => void | Promise<void>
  /**
   * Destination navigated to after successful login when `onSuccess` is not
   * managing navigation. Defaults to `'/'`; pass `null` to skip navigation.
   */
  redirectTo?: string | null
  /** Extra classes merged onto the outer wrapper. */
  className?: string
  /** Optional `data-mol-id` attribute on the outer wrapper. */
  dataMolId?: string
  /** Composable content projected beneath the form (e.g. OAuth buttons or footer links). */
  children?: unknown
}

/**
 * Composable Molecule login form using `FloatingInput`, `Button`, and the
 * standard `cm.auth*` ClassMap tokens (`primary` Sign Up + `success` Log In,
 * busy-state submit expansion, and progressive or always-visible 2FA).
 */
@Component({
  selector: 'div[mol-login-form]',
  standalone: true,
  imports: [Button, FloatingInput, Link],
  inputs: [
    'identifierMode',
    'identifier',
    'defaultIdentifier',
    'onIdentifierChange',
    'onIdentifierBlur',
    'identifierPlaceholder',
    'identifierAutoFocus',
    'passwordPlaceholder',
    'passwordAutoFocus',
    'twoFactor',
    'twoFactorPlaceholder',
    'twoFactorMaxLength',
    'signUpTo',
    'onSignUp',
    'signUpLabel',
    'showSignUp',
    'forgotPasswordTo',
    'onForgotPassword',
    'forgotPasswordLabel',
    'showForgotPassword',
    'submitLabel',
    'submittingLabel',
    'submitDisabled',
    'identifierId',
    'passwordId',
    'twoFactorId',
    'noValidate',
    'invalidField',
    'externalError',
    'formatError',
    'onSubmit',
    'onSuccess',
    'redirectTo',
    'className',
    'dataMolId',
  ],
  outputs: ['identifierChange', 'identifierBlur', 'signUp', 'forgotPassword', 'success'],
  host: {
    '[class]': 'className ?? null',
    '[attr.data-mol-id]': 'dataMolId ?? "login-form"',
  },
  template: `<form [attr.novalidate]="noValidate ? '' : null" (submit)="handleSubmit($event)">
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
      <div [class]="cm().authField">
        <span
          mol-floating-input
          [id]="passwordIdValue()"
          [name]="'password'"
          [type]="'password'"
          [value]="password()"
          (valueChange)="password.set($event)"
          [attr.autocomplete]="'current-password'"
          [attr.autofocus]="passwordAutoFocus ? '' : null"
          [required]="true"
          [attr.aria-invalid]="invalidField === 'password' ? 'true' : null"
          [placeholder]="resolvedPasswordPlaceholder()"
        ></span>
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
      <div [class]="cm().authButtonRow">
        @if (showSignUpValue() && !isBusy()) {
          @if (hasSignUpHandler()) {
            <button
              mol-button
              type="button"
              [size]="'lg'"
              [color]="'primary'"
              [className]="cm().authLoginSignup"
              (click)="handleSignUp()"
            >
              {{ resolvedSignUpLabel() }}
            </button>
          } @else {
            <a [molLink]="signUpToValue()" [class]="signUpLinkClasses()">
              {{ resolvedSignUpLabel() }}
            </a>
          }
        }
        <button
          mol-button
          type="submit"
          [size]="'lg'"
          [color]="'success'"
          [className]="submitClasses()"
          [disabled]="isBusy() || !!submitDisabled"
        >
          {{ resolvedSubmitLabel() }}
        </button>
      </div>
      @if (displayError(); as message) {
        <div [class]="cm().authFormError" role="alert" data-mol-id="login-error">
          {{ message }}
        </div>
      }
    </form>
    @if (showForgotPasswordValue()) {
      <div [class]="cm().authAfterSubmit">
        @if (hasForgotPasswordHandler()) {
          <button type="button" (click)="handleForgotPassword()" [class]="cm().forgotPasswordLink">
            {{ resolvedForgotPasswordLabel() }}
          </button>
        } @else {
          <a [molLink]="forgotPasswordToValue()" [class]="cm().forgotPasswordLink">
            {{ resolvedForgotPasswordLabel() }}
          </a>
        }
      </div>
    }
    <ng-content></ng-content>`,
})
export class LoginForm implements OnInit {
  /** Whether the identifier field is `'email'` (default) or `'username'`. */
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
  /** Focus the identifier input on mount. */
  identifierAutoFocus?: boolean = false
  /** Floating label / placeholder for the password input. */
  passwordPlaceholder?: string
  /** Focus the password input on mount. */
  passwordAutoFocus?: boolean = false
  /** Two-factor field behavior (`'progressive'` by default). */
  twoFactor?: TwoFactorDisplayMode = 'progressive'
  /** Floating label / placeholder for the two-factor input. */
  twoFactorPlaceholder?: string
  /** Maximum characters accepted in the two-factor input. */
  twoFactorMaxLength?: number
  /** Route for the secondary Sign Up button. Defaults to `'/signup'`. */
  signUpTo?: string = '/signup'
  /** Optional click callback replacing router navigation on Sign Up. */
  onSignUp?: () => void
  /** Label for the Sign Up button. */
  signUpLabel?: string
  /** Whether to show the Sign Up button beside Log In. Defaults to `true`. */
  showSignUp?: boolean = true
  /** Route for the "Forgot password?" link. Defaults to `'/forgot-password'`. */
  forgotPasswordTo?: string = '/forgot-password'
  /** Optional click callback replacing router navigation on "Forgot password?". */
  onForgotPassword?: () => void
  /** Label for the "Forgot password?" link. */
  forgotPasswordLabel?: string
  /** Whether to show the "Forgot password?" link. Defaults to `true`. */
  showForgotPassword?: boolean = true
  /** Submit button label. */
  submitLabel?: string
  /** Pending submit button label. */
  submittingLabel?: string
  /** Additional condition that disables the submit button. */
  submitDisabled?: boolean = false
  /** Optional DOM id for the identifier input. */
  identifierId?: string
  /** Optional DOM id for the password input. Defaults to `'login-password'`. */
  passwordId?: string = 'login-password'
  /** Optional DOM id for the two-factor input. Defaults to `'login-two-factor'`. */
  twoFactorId?: string = 'login-two-factor'
  /** Disable native browser constraint validation. */
  noValidate?: boolean = false
  /** Highlight a specific field with `aria-invalid="true"`. */
  invalidField?: 'identifier' | 'password' | 'twoFactor' | '' = ''
  /** External error banner. */
  externalError?: string | null = null
  /** Custom error formatter for rejected submissions. */
  formatError?: (error: unknown) => string
  /** Custom submit handler replacing `useLogin()`. */
  onSubmit?: (values: LoginFormValues) => Promise<LoginFormResult | void>
  /** Called after login succeeds (before optional `redirectTo` navigation). */
  onSuccess?: () => void | Promise<void>
  /** Destination navigated to after login. Defaults to `'/'`; `null` skips navigation. */
  redirectTo?: string | null = '/'
  /** Extra classes merged onto the outer wrapper. */
  className?: string
  /** Optional `data-mol-id` attribute on the outer wrapper. Defaults to `'login-form'`. */
  dataMolId?: string = 'login-form'

  /** Emits whenever the identifier input changes. */
  @Output() readonly identifierChange = new EventEmitter<string>()
  /** Emits when the identifier input loses focus. */
  @Output() readonly identifierBlur = new EventEmitter<void>()
  /** Emits when the Sign Up button is clicked (replaces router link when observed). */
  @Output() readonly signUp = new EventEmitter<void>()
  /** Emits when the Forgot Password button is clicked (replaces router link when observed). */
  @Output() readonly forgotPassword = new EventEmitter<void>()
  /** Emits after login succeeds. */
  @Output() readonly success = new EventEmitter<void>()

  @ViewChild('twoFactorInput') twoFactorInput?: FloatingInput

  protected readonly uncontrolledIdentifier = signal('')
  protected readonly password = signal('')
  protected readonly twoFactorToken = signal('')
  protected readonly twoFactorRequired = signal(false)
  protected readonly submitting = signal(false)
  protected readonly error = signal<string | null>(null)
  protected readonly twoFactorInvalid = signal(false)

  private readonly i18n = useTranslation()
  private readonly navigate = useNavigate()
  private readonly loginHook = useLogin()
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
      this.identifierId ?? (this.identifierMode === 'username' ? 'login-username' : 'login-email')
    )
  }

  /**
   * Resolved DOM id for the password input.
   * @returns Input id string.
   */
  passwordIdValue(): string {
    return this.passwordId ?? 'login-password'
  }

  /**
   * Resolved DOM id for the two-factor input.
   * @returns Input id string.
   */
  twoFactorIdValue(): string {
    return this.twoFactorId ?? 'login-two-factor'
  }

  /**
   * Resolved two-factor display mode.
   * @returns `'none' | 'progressive' | 'always'`.
   */
  twoFactorMode(): TwoFactorDisplayMode {
    return this.twoFactor ?? 'progressive'
  }

  /**
   * Whether a submission is currently in flight.
   * @returns True while submitting or login hook is pending.
   */
  isBusy(): boolean {
    return this.submitting() || this.loginHook.status === 'pending'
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
   * Whether the Sign Up control is shown.
   * @returns True unless `showSignUp` is `false`.
   */
  showSignUpValue(): boolean {
    return this.showSignUp !== false
  }

  /**
   * Whether Sign Up uses a callback/output button instead of a router link.
   * @returns True when `onSignUp` or `(signUp)` is provided.
   */
  hasSignUpHandler(): boolean {
    return Boolean(this.onSignUp || this.signUp.observed)
  }

  /**
   * Destination route for the Sign Up link.
   * @returns The path string.
   */
  signUpToValue(): string {
    return this.signUpTo ?? '/signup'
  }

  /**
   * Whether the "Forgot password?" control is shown.
   * @returns True unless `showForgotPassword` is `false`.
   */
  showForgotPasswordValue(): boolean {
    return this.showForgotPassword !== false
  }

  /**
   * Whether "Forgot password?" uses a callback/output button instead of a router link.
   * @returns True when `onForgotPassword` or `(forgotPassword)` is provided.
   */
  hasForgotPasswordHandler(): boolean {
    return Boolean(this.onForgotPassword || this.forgotPassword.observed)
  }

  /**
   * Destination route for the "Forgot password?" link.
   * @returns The path string.
   */
  forgotPasswordToValue(): string {
    return this.forgotPasswordTo ?? '/forgot-password'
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
        : this.i18n.t('auth.login.email', undefined, { defaultValue: 'Email' }))
    )
  }

  /**
   * Resolved placeholder/label for the password input.
   * @returns Localized label text.
   */
  resolvedPasswordPlaceholder(): string {
    return (
      this.passwordPlaceholder ??
      this.i18n.t('auth.login.password', undefined, { defaultValue: 'Password' })
    )
  }

  /**
   * Resolved placeholder/label for the two-factor input.
   * @returns Localized label text.
   */
  resolvedTwoFactorPlaceholder(): string {
    return (
      this.twoFactorPlaceholder ??
      this.i18n.t('auth.login.twoFactor', undefined, {
        defaultValue: 'Two-Factor Token (If enabled)',
      })
    )
  }

  /**
   * Resolved Sign Up label.
   * @returns Localized label text.
   */
  resolvedSignUpLabel(): string {
    return (
      this.signUpLabel ?? this.i18n.t('auth.login.signUp', undefined, { defaultValue: 'Sign up' })
    )
  }

  /**
   * Resolved Forgot Password label.
   * @returns Localized label text.
   */
  resolvedForgotPasswordLabel(): string {
    return (
      this.forgotPasswordLabel ??
      this.i18n.t('auth.login.forgotPassword', undefined, { defaultValue: 'Forgot password?' })
    )
  }

  /**
   * Resolved submit button label (switches to `submittingLabel` while busy).
   * @returns Localized label text.
   */
  resolvedSubmitLabel(): string {
    if (this.isBusy()) {
      return (
        this.submittingLabel ??
        this.i18n.t('auth.login.loggingIn', undefined, { defaultValue: 'Logging in...' })
      )
    }
    return (
      this.submitLabel ?? this.i18n.t('auth.login.logIn', undefined, { defaultValue: 'Log in' })
    )
  }

  /**
   * Classes for the Sign Up router link.
   * @returns The class string.
   */
  signUpLinkClasses(): string {
    const cm = this.cm()
    return cm.cn(cm.button({ variant: 'solid', color: 'primary', size: 'lg' }), cm.authLoginSignup)
  }

  /**
   * Extra classes for the submit button.
   * @returns The class string.
   */
  submitClasses(): string {
    const cm = this.cm()
    return this.isBusy() || !this.showSignUpValue() ? cm.authLoginSubmitFull : cm.authLoginSubmit
  }

  /**
   * Visible error message (local submission error or `externalError`).
   * @returns Error message string or null.
   */
  displayError(): string | null {
    return this.error() || this.externalError || null
  }

  /** Handles Sign Up button click. */
  handleSignUp(): void {
    this.onSignUp?.()
    this.signUp.emit()
  }

  /** Handles Forgot Password button click. */
  handleForgotPassword(): void {
    this.onForgotPassword?.()
    this.forgotPassword.emit()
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
    const trimmedToken = this.twoFactorToken().trim()
    try {
      let result: LoginFormResult | void
      if (this.onSubmit) {
        result = await this.onSubmit({
          identifier: trimmedIdentifier,
          password: this.password(),
          twoFactorToken: trimmedToken,
        })
      } else {
        const credentials = {
          email: trimmedIdentifier,
          ...(this.identifierMode === 'username' ? { username: trimmedIdentifier } : {}),
          password: this.password(),
          ...(trimmedToken ? { twoFactorToken: trimmedToken } : {}),
        }
        result = await this.loginHook.login(credentials)
      }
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
      await this.onSuccess?.()
      this.success.emit()
      const destination = this.redirectTo === undefined ? '/' : this.redirectTo
      if (destination !== null) {
        this.navigate(destination, { replace: true })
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
          this.i18n.t('auth.error.loginFailed', undefined, { defaultValue: 'Login failed' }),
          this.formatError,
        ),
      )
    } finally {
      this.submitting.set(false)
      this.cdr.markForCheck()
    }
  }
}
