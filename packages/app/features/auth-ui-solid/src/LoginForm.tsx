import { type Component, createSignal, type JSX, Show } from 'solid-js'

import { Link, useLogin, useNavigate, useTranslation } from '@molecule/app-solid'
import { getClassMap } from '@molecule/app-ui'
import { Button, FloatingInput } from '@molecule/app-ui-solid'

import { isTwoFactorChallengeError, resolveAuthError } from './errorMessage.js'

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
  /** Controlled identifier value (for cross-view state such as `useAuthFormState`). */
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
   * Custom submit handler. When omitted, submits through `@molecule/app-solid`'s
   * `useLogin()` primitive.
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
  /** Composable content rendered beneath the form (e.g. `<OAuthButtons />` or footer links). */
  children?: JSX.Element
}

/**
 * Composable Molecule login form using `<FloatingInput>`, `<Button>`, and the
 * standard `cm.auth*` ClassMap tokens (`primary` Sign Up + `success` Log In,
 * busy-state submit expansion, and progressive or always-visible 2FA).
 *
 * @param props - Component props (see {@link LoginFormProps}).
 */
export const LoginForm: Component<LoginFormProps> = (props) => {
  const cm = getClassMap()
  const { t } = useTranslation()
  const navigate = useNavigate()
  const { status: loginStatus, login } = useLogin()

  const [uncontrolledIdentifier, setUncontrolledIdentifier] = createSignal(
    props.defaultIdentifier ?? '',
  )
  const identifier = (): string =>
    props.identifier !== undefined ? props.identifier : uncontrolledIdentifier()
  const setIdentifier = (next: string): void => {
    if (props.identifier === undefined) setUncontrolledIdentifier(next)
    props.onIdentifierChange?.(next)
  }

  const [password, setPassword] = createSignal('')
  const [twoFactorToken, setTwoFactorToken] = createSignal('')
  const [twoFactorRequired, setTwoFactorRequired] = createSignal(false)
  const [submitting, setSubmitting] = createSignal(false)
  const [error, setError] = createSignal<string | null>(null)
  const [twoFactorInvalid, setTwoFactorInvalid] = createSignal(false)
  let twoFactorRef: HTMLInputElement | null = null

  const identifierMode = (): 'email' | 'username' => props.identifierMode ?? 'email'
  const twoFactor = (): TwoFactorDisplayMode => props.twoFactor ?? 'progressive'
  const showSignUp = (): boolean => props.showSignUp ?? true
  const showForgotPassword = (): boolean => props.showForgotPassword ?? true
  const redirectTo = (): string | null => (props.redirectTo === undefined ? '/' : props.redirectTo)
  const resolvedIdentifierId = (): string =>
    props.identifierId ?? (identifierMode() === 'username' ? 'login-username' : 'login-email')
  const isBusy = (): boolean => submitting() || loginStatus() === 'pending'
  const showTwoFactorField = (): boolean =>
    twoFactor() === 'always' || (twoFactor() === 'progressive' && twoFactorRequired())

  const focusTwoFactor = (): void => {
    if (twoFactorRef) {
      twoFactorRef.focus()
      return
    }
    if (typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function') {
      window.requestAnimationFrame(() => twoFactorRef?.focus())
    }
  }

  const handleSubmit = async (event: SubmitEvent): Promise<void> => {
    event.preventDefault()
    if (isBusy()) return
    setError(null)
    setTwoFactorInvalid(false)
    setSubmitting(true)
    const trimmedIdentifier = identifier().trim()
    const trimmedToken = twoFactorToken().trim()
    try {
      let result: LoginFormResult | void
      if (props.onSubmit) {
        result = await props.onSubmit({
          identifier: trimmedIdentifier,
          password: password(),
          twoFactorToken: trimmedToken,
        })
      } else {
        const credentials = {
          email: trimmedIdentifier,
          ...(identifierMode() === 'username' ? { username: trimmedIdentifier } : {}),
          password: password(),
          ...(trimmedToken ? { twoFactorToken: trimmedToken } : {}),
        }
        result = await login(credentials)
      }
      if (result?.twoFactorRequired) {
        setTwoFactorRequired(true)
        setTwoFactorInvalid(true)
        setError(
          t('user.error.tokenRequired', undefined, {
            defaultValue: 'Token is required.',
          }),
        )
        focusTwoFactor()
        return
      }
      await props.onSuccess?.()
      const target = redirectTo()
      if (target !== null) {
        navigate(target, { replace: true })
      }
    } catch (caught) {
      if (isTwoFactorChallengeError(caught) && twoFactor() !== 'none') {
        setTwoFactorRequired(true)
        setTwoFactorInvalid(true)
        focusTwoFactor()
      }
      setError(
        resolveAuthError(
          caught,
          t('auth.error.loginFailed', undefined, { defaultValue: 'Login failed' }),
          props.formatError,
        ),
      )
    } finally {
      setSubmitting(false)
    }
  }

  const resolvedIdentifierPlaceholder = (): string =>
    props.identifierPlaceholder ??
    (identifierMode() === 'username'
      ? t('auth.username', undefined, { defaultValue: 'Username' })
      : t('auth.login.email', undefined, { defaultValue: 'Email' }))
  const resolvedPasswordPlaceholder = (): string =>
    props.passwordPlaceholder ?? t('auth.login.password', undefined, { defaultValue: 'Password' })
  const resolvedTwoFactorPlaceholder = (): string =>
    props.twoFactorPlaceholder ??
    t('auth.login.twoFactor', undefined, { defaultValue: 'Two-Factor Token (If enabled)' })
  const displayError = (): string | null => error() || props.externalError || null

  return (
    <div class={props.className} data-mol-id={props.dataMolId ?? 'login-form'}>
      <form noValidate={props.noValidate} onSubmit={(event) => void handleSubmit(event)}>
        <div class={cm.authField}>
          <FloatingInput
            id={resolvedIdentifierId()}
            name={identifierMode() === 'username' ? 'username' : 'email'}
            type={identifierMode() === 'username' ? 'text' : 'email'}
            value={identifier()}
            onValueChange={setIdentifier}
            onBlur={props.onIdentifierBlur ? () => props.onIdentifierBlur?.() : undefined}
            autocomplete={identifierMode() === 'username' ? 'username' : 'email'}
            autofocus={props.identifierAutoFocus || undefined}
            required
            aria-invalid={props.invalidField === 'identifier' || undefined}
            placeholder={resolvedIdentifierPlaceholder()}
          />
        </div>
        <div class={cm.authField}>
          <FloatingInput
            id={props.passwordId ?? 'login-password'}
            name="password"
            type="password"
            value={password()}
            onValueChange={setPassword}
            autocomplete="current-password"
            autofocus={props.passwordAutoFocus || undefined}
            required
            aria-invalid={props.invalidField === 'password' || undefined}
            placeholder={resolvedPasswordPlaceholder()}
          />
        </div>
        <Show when={showTwoFactorField()}>
          <div class={cm.authField}>
            <FloatingInput
              ref={(el) => {
                twoFactorRef = el
              }}
              id={props.twoFactorId ?? 'login-two-factor'}
              name="twoFactorToken"
              type="text"
              inputMode={
                props.twoFactorMaxLength && props.twoFactorMaxLength > 10 ? undefined : 'numeric'
              }
              maxLength={props.twoFactorMaxLength}
              value={twoFactorToken()}
              onValueChange={setTwoFactorToken}
              autocomplete="one-time-code"
              required={twoFactor() === 'progressive' && twoFactorRequired()}
              aria-invalid={props.invalidField === 'twoFactor' || twoFactorInvalid() || undefined}
              placeholder={resolvedTwoFactorPlaceholder()}
            />
          </div>
        </Show>
        <div class={cm.authButtonRow}>
          <Show when={showSignUp() && !isBusy()}>
            <Show
              when={props.onSignUp}
              fallback={
                <Link
                  to={props.signUpTo ?? '/signup'}
                  class={cm.cn(
                    cm.button({ variant: 'solid', color: 'primary', size: 'lg' }),
                    cm.authLoginSignup,
                  )}
                >
                  {props.signUpLabel ??
                    t('auth.login.signUp', undefined, { defaultValue: 'Sign up' })}
                </Link>
              }
            >
              <Button
                type="button"
                size="lg"
                color="primary"
                className={cm.authLoginSignup}
                onClick={() => props.onSignUp?.()}
              >
                {props.signUpLabel ??
                  t('auth.login.signUp', undefined, { defaultValue: 'Sign up' })}
              </Button>
            </Show>
          </Show>
          <Button
            type="submit"
            size="lg"
            color="success"
            className={isBusy() || !showSignUp() ? cm.authLoginSubmitFull : cm.authLoginSubmit}
            disabled={isBusy() || props.submitDisabled}
          >
            {isBusy()
              ? (props.submittingLabel ??
                t('auth.login.loggingIn', undefined, { defaultValue: 'Logging in...' }))
              : (props.submitLabel ?? t('auth.login.logIn', undefined, { defaultValue: 'Log in' }))}
          </Button>
        </div>
        <Show when={displayError()}>
          <div class={cm.authFormError} role="alert" data-mol-id="login-error">
            {displayError()}
          </div>
        </Show>
      </form>
      <Show when={showForgotPassword()}>
        <div class={cm.authAfterSubmit}>
          <Show
            when={props.onForgotPassword}
            fallback={
              <Link to={props.forgotPasswordTo ?? '/forgot-password'} class={cm.forgotPasswordLink}>
                {props.forgotPasswordLabel ??
                  t('auth.login.forgotPassword', undefined, { defaultValue: 'Forgot password?' })}
              </Link>
            }
          >
            <button
              type="button"
              onClick={() => props.onForgotPassword?.()}
              class={cm.forgotPasswordLink}
            >
              {props.forgotPasswordLabel ??
                t('auth.login.forgotPassword', undefined, { defaultValue: 'Forgot password?' })}
            </button>
          </Show>
        </div>
      </Show>
      {props.children}
    </div>
  )
}
