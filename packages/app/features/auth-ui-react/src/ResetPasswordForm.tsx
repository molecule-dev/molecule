import { type JSX, type ReactNode, useRef, useState } from 'react'

import { useLogin, useNavigate, usePasswordReset, useTranslation } from '@molecule/app-react'
import { getClassMap, type KitEvent } from '@molecule/app-ui'
import { Button, FloatingInput, Icon } from '@molecule/app-ui-react'
import { Box, FormArea, Link, Text } from '@molecule/app-ui-react/elements'

import { isTwoFactorChallengeError, resolveAuthError } from './errorMessage.js'
import type { TwoFactorDisplayMode } from './LoginForm.js'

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
   * `login` via `@molecule/app-react`.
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
  /** Composable extra fields rendered inside the form before the button row. */
  children?: ReactNode
}

/**
 * Composable Molecule reset-password form using `<FloatingInput>`, `<Button>`,
 * and standard `cm.auth*` layout classes, with progressive or always-visible
 * two-factor support and Back navigation.
 *
 * @param props - Component props (see {@link ResetPasswordFormProps}).
 */
export function ResetPasswordForm({
  identifierMode = 'email',
  showIdentifier = true,
  identifier: identifierProp,
  defaultIdentifier = '',
  onIdentifierChange,
  onIdentifierBlur,
  identifierPlaceholder,
  identifierAutoFocus = false,
  showToken = true,
  initialToken = '',
  tokenPlaceholder,
  passwordPlaceholder,
  passwordAutoFocus = false,
  minPasswordLength = 8,
  showPasswordHint = false,
  twoFactor = 'progressive',
  twoFactorPlaceholder,
  twoFactorMaxLength,
  backTo = '/login',
  onBack,
  showBack = true,
  submitLabel,
  submittingLabel,
  successMessage,
  identifierId,
  passwordId = 'reset-password',
  twoFactorId = 'reset-two-factor',
  noValidate = false,
  invalidField = '',
  formatError,
  onSubmit,
  onSuccess,
  redirectTo = '/',
  className,
  dataMolId = 'reset-password-form',
  children,
}: ResetPasswordFormProps): JSX.Element {
  const cm = getClassMap()
  const { t } = useTranslation()
  const navigate = useNavigate()
  const { confirmStatus, confirmReset } = usePasswordReset()
  const { status: loginStatus, login } = useLogin()

  const [uncontrolledIdentifier, setUncontrolledIdentifier] = useState(defaultIdentifier)
  const identifier = identifierProp !== undefined ? identifierProp : uncontrolledIdentifier
  const setIdentifier = (next: string): void => {
    if (identifierProp === undefined) setUncontrolledIdentifier(next)
    onIdentifierChange?.(next)
  }

  const [token, setToken] = useState(initialToken)
  const [password, setPassword] = useState('')
  const [twoFactorToken, setTwoFactorToken] = useState('')
  const [twoFactorRequired, setTwoFactorRequired] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  const [completed, setCompleted] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [twoFactorInvalid, setTwoFactorInvalid] = useState(false)
  const twoFactorRef = useRef<HTMLInputElement | null>(null)

  const resolvedIdentifierId =
    identifierId ?? (identifierMode === 'username' ? 'reset-username' : 'reset-email')
  const isBusy = submitting || confirmStatus === 'pending' || loginStatus === 'pending'
  const showTwoFactorField =
    twoFactor === 'always' || (twoFactor === 'progressive' && twoFactorRequired)
  const backAriaLabel = t('common.goBack', undefined, { defaultValue: 'Go back' })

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
    const trimmedToken = token.trim()
    const trimmedCode = twoFactorToken.trim()
    try {
      if (onSubmit) {
        const result = await onSubmit({
          identifier: trimmedIdentifier,
          token: trimmedToken,
          password,
          twoFactorToken: trimmedCode,
        })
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
      } else {
        await confirmReset({
          token: trimmedToken,
          password,
          ...(trimmedCode ? { twoFactorToken: trimmedCode } : {}),
        })
        if (showIdentifier && trimmedIdentifier) {
          const result = await login({
            email: trimmedIdentifier,
            ...(identifierMode === 'username' ? { username: trimmedIdentifier } : {}),
            password,
            ...(trimmedCode ? { twoFactorToken: trimmedCode } : {}),
          })
          await onSuccess?.()
          if (redirectTo !== null) {
            navigate(result?.twoFactorRequired ? backTo : redirectTo, { replace: true })
          } else {
            setCompleted(true)
          }
          return
        }
      }
      await onSuccess?.()
      if (redirectTo !== null) {
        navigate(redirectTo, { replace: true })
      } else {
        setCompleted(true)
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
          t('auth.resetPassword.couldNotReset', undefined, {
            defaultValue: 'Could not reset password.',
          }),
          formatError,
        ),
      )
    } finally {
      setSubmitting(false)
    }
  }

  const renderBackControl = (): ReactNode => {
    if (!showBack) return null
    if (onBack) {
      return (
        <Button
          type="button"
          size="lg"
          color="secondary"
          className={cm.authBackButton}
          onClick={onBack}
          aria-label={backAriaLabel}
        >
          <Icon name="arrow-left" size={25} />
        </Button>
      )
    }
    return (
      <Link
        to={backTo}
        className={cm.cn(
          cm.button({ variant: 'solid', color: 'secondary', size: 'lg' }),
          cm.authBackButton,
        )}
        aria-label={backAriaLabel}
      >
        <Icon name="arrow-left" size={25} />
      </Link>
    )
  }

  if (completed) {
    return (
      <Box as="div" className={className} data-mol-id={dataMolId}>
        <Text as="p" role="status" className={cm.authField}>
          {successMessage ??
            t('auth.resetPassword.passwordUpdated', undefined, {
              defaultValue: 'Password updated.',
            })}
        </Text>
        {showBack ? (
          <Box as="div" className={cm.authButtonRow}>
            {renderBackControl()}
          </Box>
        ) : null}
      </Box>
    )
  }

  const resolvedIdentifierPlaceholder =
    identifierPlaceholder ??
    (identifierMode === 'username'
      ? t('auth.username', undefined, { defaultValue: 'Username' })
      : t('auth.resetPassword.email', undefined, { defaultValue: 'Email' }))

  return (
    <Box as="div" className={className} data-mol-id={dataMolId}>
      <FormArea as="form" noValidate={noValidate} onSubmit={(event) => void handleSubmit(event)}>
        {showIdentifier ? (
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
        ) : null}
        {showToken ? (
          <Box as="div" className={cm.authField}>
            <FloatingInput
              id="reset-token"
              name="token"
              type="text"
              value={token}
              onValueChange={setToken}
              autoComplete="one-time-code"
              required
              placeholder={
                tokenPlaceholder ??
                t('auth.resetPassword.token', undefined, { defaultValue: 'Password Reset Token' })
              }
            />
          </Box>
        ) : null}
        <Box as="div" className={cm.authField}>
          <FloatingInput
            id={passwordId}
            name="password"
            type="password"
            value={password}
            onValueChange={setPassword}
            autoComplete="new-password"
            autoFocus={passwordAutoFocus}
            minLength={minPasswordLength}
            aria-describedby={showPasswordHint ? 'reset-password-hint' : undefined}
            required
            aria-invalid={invalidField === 'password' || undefined}
            placeholder={
              passwordPlaceholder ??
              t('auth.resetPassword.newPassword', undefined, {
                defaultValue: 'Enter New Password',
              })
            }
          />
          {showPasswordHint ? (
            <Text as="p" id="reset-password-hint" className={cm.formHint}>
              {t(
                'forms.minLength',
                { minLength: minPasswordLength },
                { defaultValue: 'Must be at least {{minLength}} characters' },
              )}
            </Text>
          ) : null}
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
              placeholder={
                twoFactorPlaceholder ??
                t('auth.resetPassword.twoFactor', undefined, {
                  defaultValue: 'Two-Factor Token (If enabled)',
                })
              }
            />
          </Box>
        ) : null}
        {children}
        <Box as="div" className={cm.authButtonRow}>
          {!isBusy ? renderBackControl() : null}
          <Button
            type="submit"
            size="lg"
            color="success"
            className={isBusy || !showBack ? cm.authLoginSubmitFull : cm.authSubmitButton}
            disabled={isBusy}
          >
            {isBusy
              ? (submittingLabel ??
                t('auth.resetPassword.loggingIn', undefined, { defaultValue: 'Logging in...' }))
              : (submitLabel ??
                t('auth.resetPassword.submit', undefined, {
                  defaultValue: 'Set password & log in',
                }))}
          </Button>
        </Box>
        {error ? (
          <Box as="div" className={cm.authFormError} role="alert" data-mol-id="reset-error">
            {error}
          </Box>
        ) : null}
      </FormArea>
    </Box>
  )
}
