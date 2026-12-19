/**
 * SignupForm component (React parity).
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

import { Link, useNavigate, useSignup, useTranslation } from '@molecule/app-angular'
import { getClassMap, type UIClassMap } from '@molecule/app-ui'
import { Button, FloatingInput, Icon } from '@molecule/app-ui-angular'

import { resolveAuthError } from './error-message.js'

/** Values passed to {@link SignupFormProps.onSubmit}. */
export interface SignupFormValues {
  /** Trimmed identifier (email or username depending on `identifierMode`). */
  identifier: string
  /** Entered password. */
  password: string
  /** Trimmed display name when `showName` is enabled. */
  name: string
}

/** Props for {@link SignupForm}. */
export interface SignupFormProps {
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
  /** Minimum password length enforced by the input and hint. Defaults to `8`. */
  minPasswordLength?: number
  /** Whether to show the minimum password length hint under the password field. Defaults to `false`. */
  showPasswordHint?: boolean
  /** Whether to show the optional Name field. Defaults to `true`. */
  showName?: boolean
  /** Floating label / placeholder for the Name input. */
  namePlaceholder?: string
  /** Route for the secondary Back button. Defaults to `'/login'`. */
  backTo?: string
  /** Optional click callback replacing router navigation on the Back button. */
  onBack?: () => void
  /** Whether to show the Back button beside the submit button. Defaults to `true`. */
  showBack?: boolean
  /** Submit button label. Defaults to `t('auth.signup.signUp')`. */
  submitLabel?: string
  /** Pending submit button label. Defaults to `t('auth.signup.signingUp')`. */
  submittingLabel?: string
  /** Additional condition that disables the submit button (e.g. unsolved captcha). */
  submitDisabled?: boolean
  /** Optional DOM id for the identifier input. Defaults to `'signup-username'` or `'signup-email'`. */
  identifierId?: string
  /** Optional DOM id for the password input. Defaults to `'signup-password'`. */
  passwordId?: string
  /** Disable native browser constraint validation (useful with custom `onSubmit` validation). */
  noValidate?: boolean
  /** Highlight a specific field with `aria-invalid="true"`. */
  invalidField?: 'identifier' | 'password' | 'name' | ''
  /** External error message shown below the button row. */
  externalError?: string | null
  /** Custom error formatter for rejected submissions. */
  formatError?: (error: unknown) => string
  /**
   * Custom submit handler. When omitted, submits through `@molecule/app-angular`'s
   * `useSignup()` hook.
   */
  onSubmit?: (values: SignupFormValues) => Promise<void>
  /** Called after signup succeeds (before optional `redirectTo` navigation). */
  onSuccess?: () => void | Promise<void>
  /**
   * Destination navigated to after successful signup. Defaults to `'/'`; pass
   * `null` to skip navigation.
   */
  redirectTo?: string | null
  /** Extra classes merged onto the outer wrapper. */
  className?: string
  /** Optional `data-mol-id` attribute on the outer wrapper. */
  dataMolId?: string
  /**
   * Composable extra fields or widgets projected inside the form right before
   * the button row (e.g. plan Select, first/last name FloatingInput, backup
   * email, or captcha gate).
   */
  children?: unknown
}

/**
 * Composable Molecule signup form using `FloatingInput`, `Button`, and the
 * standard `cm.auth*` ClassMap tokens (`secondary` Back arrow + `primary` Sign
 * Up, busy-state submit expansion, and composable `<ng-content>` for
 * app-specific fields).
 */
@Component({
  selector: 'div[mol-signup-form]',
  standalone: true,
  imports: [Button, FloatingInput, Icon, Link],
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
    'minPasswordLength',
    'showPasswordHint',
    'showName',
    'namePlaceholder',
    'backTo',
    'onBack',
    'showBack',
    'submitLabel',
    'submittingLabel',
    'submitDisabled',
    'identifierId',
    'passwordId',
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
  outputs: ['identifierChange', 'identifierBlur', 'back', 'success'],
  host: {
    '[class]': 'className ?? null',
    '[attr.data-mol-id]': 'dataMolId ?? "signup-form"',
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
        [attr.autocomplete]="'new-password'"
        [attr.autofocus]="passwordAutoFocus ? '' : null"
        [attr.minlength]="minPasswordLengthValue()"
        [attr.aria-describedby]="showPasswordHint ? 'signup-password-hint' : null"
        [required]="true"
        [attr.aria-invalid]="invalidField === 'password' ? 'true' : null"
        [placeholder]="resolvedPasswordPlaceholder()"
      ></span>
      @if (showPasswordHint) {
        <p id="signup-password-hint" [class]="cm().formHint">
          {{ passwordHintText() }}
        </p>
      }
    </div>
    @if (showNameValue()) {
      <div [class]="cm().authField">
        <span
          mol-floating-input
          [id]="'signup-name'"
          [name]="'name'"
          [type]="'text'"
          [value]="name()"
          (valueChange)="name.set($event)"
          [attr.autocomplete]="'name'"
          [attr.aria-invalid]="invalidField === 'name' ? 'true' : null"
          [placeholder]="resolvedNamePlaceholder()"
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
        [color]="'primary'"
        [className]="submitClasses()"
        [disabled]="isBusy() || !!submitDisabled"
      >
        {{ resolvedSubmitLabel() }}
      </button>
    </div>
    @if (displayError(); as message) {
      <div [class]="cm().authFormError" role="alert" data-mol-id="signup-error">
        {{ message }}
      </div>
    }
  </form>`,
})
export class SignupForm implements OnInit {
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
  /** Minimum password length enforced by the input and hint. Defaults to `8`. */
  minPasswordLength?: number = 8
  /** Whether to show the minimum password length hint under the password field. Defaults to `false`. */
  showPasswordHint?: boolean = false
  /** Whether to show the optional Name field. Defaults to `true`. */
  showName?: boolean = true
  /** Floating label / placeholder for the Name input. */
  namePlaceholder?: string
  /** Route for the secondary Back button. Defaults to `'/login'`. */
  backTo?: string = '/login'
  /** Optional click callback replacing router navigation on the Back button. */
  onBack?: () => void
  /** Whether to show the Back button beside Submit. Defaults to `true`. */
  showBack?: boolean = true
  /** Submit button label. */
  submitLabel?: string
  /** Pending submit button label. */
  submittingLabel?: string
  /** Additional condition that disables the submit button. */
  submitDisabled?: boolean = false
  /** Optional DOM id for the identifier input. */
  identifierId?: string
  /** Optional DOM id for the password input. Defaults to `'signup-password'`. */
  passwordId?: string = 'signup-password'
  /** Disable native browser constraint validation. */
  noValidate?: boolean = false
  /** Highlight a specific field with `aria-invalid="true"`. */
  invalidField?: 'identifier' | 'password' | 'name' | '' = ''
  /** External error message shown below the button row. */
  externalError?: string | null = null
  /** Custom error formatter for rejected submissions. */
  formatError?: (error: unknown) => string
  /** Custom submit handler replacing `useSignup()`. */
  onSubmit?: (values: SignupFormValues) => Promise<void>
  /** Called after signup succeeds (before optional `redirectTo` navigation). */
  onSuccess?: () => void | Promise<void>
  /** Destination navigated to after signup. Defaults to `'/'`; `null` skips navigation. */
  redirectTo?: string | null = '/'
  /** Extra classes merged onto the outer wrapper. */
  className?: string
  /** Optional `data-mol-id` attribute on the outer wrapper. Defaults to `'signup-form'`. */
  dataMolId?: string = 'signup-form'

  /** Emits whenever the identifier input changes. */
  @Output() readonly identifierChange = new EventEmitter<string>()
  /** Emits when the identifier input loses focus. */
  @Output() readonly identifierBlur = new EventEmitter<void>()
  /** Emits when the Back button is clicked (replaces router link when observed). */
  @Output() readonly back = new EventEmitter<void>()
  /** Emits after signup succeeds. */
  @Output() readonly success = new EventEmitter<void>()

  protected readonly uncontrolledIdentifier = signal('')
  protected readonly password = signal('')
  protected readonly name = signal('')
  protected readonly submitting = signal(false)
  protected readonly error = signal<string | null>(null)

  private readonly i18n = useTranslation()
  private readonly navigate = useNavigate()
  private readonly signupHook = useSignup()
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
      this.identifierId ?? (this.identifierMode === 'username' ? 'signup-username' : 'signup-email')
    )
  }

  /**
   * Resolved DOM id for the password input.
   * @returns Input id string.
   */
  passwordIdValue(): string {
    return this.passwordId ?? 'signup-password'
  }

  /**
   * Resolved minimum password length.
   * @returns Minimum character count (defaults to 8).
   */
  minPasswordLengthValue(): number {
    return this.minPasswordLength ?? 8
  }

  /**
   * Whether the optional Name field renders.
   * @returns True unless `showName` is `false`.
   */
  showNameValue(): boolean {
    return this.showName !== false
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
   * @returns True while submitting or signup hook is pending.
   */
  isBusy(): boolean {
    return this.submitting() || this.signupHook.status === 'pending'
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
        : this.i18n.t('auth.signup.email', undefined, { defaultValue: 'Email (Required)' }))
    )
  }

  /**
   * Resolved placeholder/label for the password input.
   * @returns Localized label text.
   */
  resolvedPasswordPlaceholder(): string {
    return (
      this.passwordPlaceholder ??
      this.i18n.t('auth.signup.password', undefined, { defaultValue: 'Password (Required)' })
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
   * Resolved placeholder/label for the Name input.
   * @returns Localized label text.
   */
  resolvedNamePlaceholder(): string {
    return (
      this.namePlaceholder ??
      this.i18n.t('auth.signup.name', undefined, { defaultValue: 'Name (optional)' })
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
   * Resolved submit button label.
   * @returns Localized label text.
   */
  resolvedSubmitLabel(): string {
    if (this.isBusy()) {
      return (
        this.submittingLabel ??
        this.i18n.t('auth.signup.signingUp', undefined, { defaultValue: 'Signing up...' })
      )
    }
    return (
      this.submitLabel ?? this.i18n.t('auth.signup.signUp', undefined, { defaultValue: 'Sign up' })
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

  /**
   * Visible error message (local submission error or `externalError`).
   * @returns Error message string or null.
   */
  displayError(): string | null {
    return this.error() || this.externalError || null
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
    const trimmedName = this.name().trim()
    try {
      if (this.onSubmit) {
        await this.onSubmit({
          identifier: trimmedIdentifier,
          password: this.password(),
          name: trimmedName,
        })
      } else {
        await this.signupHook.signup({
          email: trimmedIdentifier,
          password: this.password(),
          name: trimmedName || undefined,
        })
      }
      await this.onSuccess?.()
      this.success.emit()
      const destination = this.redirectTo === undefined ? '/' : this.redirectTo
      if (destination !== null) {
        this.navigate(destination, { replace: true })
      }
    } catch (caught) {
      this.error.set(
        resolveAuthError(
          caught,
          this.i18n.t('auth.error.registrationFailed', undefined, {
            defaultValue: 'Registration failed',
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
