import { type JSX, type ReactNode, useRef, useState } from 'react'

import { useNavigate, useTranslation } from '@molecule/app-react'
import { useLogin } from '@molecule/app-react'
import { getClassMap, type KitEvent } from '@molecule/app-ui'
import { Button, FloatingInput } from '@molecule/app-ui-react'
import { Box, FormArea, Link, Pressable } from '@molecule/app-ui-react/elements'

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
   * Custom submit handler. When omitted, submits through `@molecule/app-react`'s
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
  /** Composable content rendered beneath the form (e.g. `<OAuthButtons />` or footer links). */
  children?: ReactNode
}

/**
 * Composable Molecule login form using `<FloatingInput>`, `<Button>`, and the
 * standard `cm.auth*` ClassMap tokens (`primary` Sign Up + `success` Log In,
 * busy-state submit expansion, and progressive or always-visible 2FA).
 *
 * @param props - Component props (see {@link LoginFormProps}).
 */
export function LoginForm({
  identifierMode = 'email',
  identifier: identifierProp,
  defaultIdentifier = '',
  onIdentifierChange,
  onIdentifierBlur,
  identifierPlaceholder,
  identifierAutoFocus = false,
  passwordPlaceholder,
  passwordAutoFocus = false,
  twoFactor = 'progressive',
  twoFactorPlaceholder,
  twoFactorMaxLength,
  signUpTo = '/signup',
  onSignUp,
  signUpLabel,
  showSignUp = true,
  forgotPasswordTo = '/forgot-password',
  onForgotPassword,
  forgotPasswordLabel,
  showForgotPassword = true,
  submitLabel,
  submittingLabel,
  submitDisabled = false,
  identifierId,
  passwordId = 'login-password',
  twoFactorId = 'login-two-factor',
  noValidate = false,
  invalidField = '',
  externalError = null,
  formatError,
  onSubmit,
  onSuccess,
  redirectTo = '/',
  className,
  dataMolId = 'login-form',
  children,
}: LoginFormProps): JSX.Element {
  const cm = getClassMap()
  const { t } = useTranslation()
  const navigate = useNavigate()
  const { status: loginStatus, login } = useLogin()

  const [uncontrolledIdentifier, setUncontrolledIdentifier] = useState(defaultIdentifier)
  const identifier = identifierProp !== undefined ? identifierProp : uncontrolledIdentifier
  const setIdentifier = (next: string): void => {
    if (identifierProp === undefined) setUncontrolledIdentifier(next)
    onIdentifierChange?.(next)
  }

  const [password, setPassword] = useState('')
  const [twoFactorToken, setTwoFactorToken] = useState('')
  const [twoFactorRequired, setTwoFactorRequired] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [twoFactorInvalid, setTwoFactorInvalid] = useState(false)
  const twoFactorRef = useRef<HTMLInputElement | null>(null)

  const resolvedIdentifierId =
    identifierId ?? (identifierMode === 'username' ? 'login-username' : 'login-email')
  const isBusy = submitting || loginStatus === 'pending'
  const showTwoFactorField =
    twoFactor === 'always' || (twoFactor === 'progressive' && twoFactorRequired)

  const focusTwoFactor = (): void => {
    if (twoFactorRef.current) {
      twoFactorRef.current.focus()
      return
    }
    if (typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function') {
      window.requestAnimationFrame(() => twoFactorRef.current?.focus())
    }
  }

  const handleSubmit = async (event: KitEvent): Promise<void> => {
    event.preventDefault()
    if (isBusy) return
    setError(null)
    setTwoFactorInvalid(false)
    setSubmitting(true)
    const trimmedIdentifier = identifier.trim()
    const trimmedToken = twoFactorToken.trim()
    try {
      let result: LoginFormResult | void
      if (onSubmit) {
        result = await onSubmit({
          identifier: trimmedIdentifier,
          password,
          twoFactorToken: trimmedToken,
        })
      } else {
        const credentials = {
          email: trimmedIdentifier,
          ...(identifierMode === 'username' ? { username: trimmedIdentifier } : {}),
          password,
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
      await onSuccess?.()
      if (redirectTo !== null) {
        navigate(redirectTo, { replace: true })
      }
    } catch (caught) {
      if (isTwoFactorChallengeError(caught) && twoFactor !== 'none') {
        setTwoFactorRequired(true)
        setTwoFactorInvalid(true)
        focusTwoFactor()
      }
      setError(
        resolveAuthError(
          caught,
          t('auth.error.loginFailed', undefined, { defaultValue: 'Login failed' }),
          formatError,
        ),
      )
    } finally {
      setSubmitting(false)
    }
  }

  const resolvedIdentifierPlaceholder =
    identifierPlaceholder ??
    (identifierMode === 'username'
      ? t('auth.username', undefined, { defaultValue: 'Username' })
      : t('auth.login.email', undefined, { defaultValue: 'Email' }))
  const resolvedPasswordPlaceholder =
    passwordPlaceholder ?? t('auth.login.password', undefined, { defaultValue: 'Password' })
  const resolvedTwoFactorPlaceholder =
    twoFactorPlaceholder ??
    t('auth.login.twoFactor', undefined, { defaultValue: 'Two-Factor Token (If enabled)' })
  const displayError = error || externalError

  return (
    <Box as="div" className={className} data-mol-id={dataMolId}>
      <FormArea as="form" noValidate={noValidate} onSubmit={(event) => void handleSubmit(event)}>
        <Box as="div" className={cm.authField}>
          <FloatingInput
            id={resolvedIdentifierId}
            name={identifierMode === 'username' ? 'username' : 'email'}
            type={identifierMode === 'username' ? 'text' : 'email'}
            value={identifier}
            onValueChange={setIdentifier}
            onBlur={onIdentifierBlur}
            autoComplete={identifierMode === 'username' ? 'username' : 'email'}
            autoFocus={identifierAutoFocus}
            required
            aria-invalid={invalidField === 'identifier' || undefined}
            placeholder={resolvedIdentifierPlaceholder}
          />
        </Box>
        <Box as="div" className={cm.authField}>
          <FloatingInput
            id={passwordId}
            name="password"
            type="password"
            value={password}
            onValueChange={setPassword}
            autoComplete="current-password"
            autoFocus={passwordAutoFocus}
            required
            aria-invalid={invalidField === 'password' || undefined}
            placeholder={resolvedPasswordPlaceholder}
          />
        </Box>
        {showTwoFactorField ? (
          <Box as="div" className={cm.authField}>
            <FloatingInput
              ref={twoFactorRef}
              id={twoFactorId}
              name="twoFactorToken"
              type="text"
              inputMode={twoFactorMaxLength && twoFactorMaxLength > 10 ? undefined : 'numeric'}
              maxLength={twoFactorMaxLength}
              value={twoFactorToken}
              onValueChange={setTwoFactorToken}
              autoComplete="one-time-code"
              required={twoFactor === 'progressive' && twoFactorRequired}
              aria-invalid={invalidField === 'twoFactor' || twoFactorInvalid || undefined}
              placeholder={resolvedTwoFactorPlaceholder}
            />
          </Box>
        ) : null}
        <Box as="div" className={cm.authButtonRow}>
          {showSignUp && !isBusy ? (
            onSignUp ? (
              <Button
                type="button"
                size="lg"
                color="primary"
                className={cm.authLoginSignup}
                onClick={onSignUp}
              >
                {signUpLabel ?? t('auth.login.signUp', undefined, { defaultValue: 'Sign up' })}
              </Button>
            ) : (
              <Link
                to={signUpTo}
                className={cm.cn(
                  cm.button({ variant: 'solid', color: 'primary', size: 'lg' }),
                  cm.authLoginSignup,
                )}
              >
                {signUpLabel ?? t('auth.login.signUp', undefined, { defaultValue: 'Sign up' })}
              </Link>
            )
          ) : null}
          <Button
            type="submit"
            size="lg"
            color="success"
            className={isBusy || !showSignUp ? cm.authLoginSubmitFull : cm.authLoginSubmit}
            disabled={isBusy || submitDisabled}
          >
            {isBusy
              ? (submittingLabel ??
                t('auth.login.loggingIn', undefined, { defaultValue: 'Logging in...' }))
              : (submitLabel ?? t('auth.login.logIn', undefined, { defaultValue: 'Log in' }))}
          </Button>
        </Box>
        {displayError ? (
          <Box as="div" className={cm.authFormError} role="alert" data-mol-id="login-error">
            {displayError}
          </Box>
        ) : null}
      </FormArea>
      {showForgotPassword ? (
        <Box as="div" className={cm.authAfterSubmit}>
          {onForgotPassword ? (
            <Pressable
              as="button"
              type="button"
              onClick={onForgotPassword}
              className={cm.forgotPasswordLink}
            >
              {forgotPasswordLabel ??
                t('auth.login.forgotPassword', undefined, { defaultValue: 'Forgot password?' })}
            </Pressable>
          ) : (
            <Link to={forgotPasswordTo} className={cm.forgotPasswordLink}>
              {forgotPasswordLabel ??
                t('auth.login.forgotPassword', undefined, { defaultValue: 'Forgot password?' })}
            </Link>
          )}
        </Box>
      ) : null}
      {children}
    </Box>
  )
}
