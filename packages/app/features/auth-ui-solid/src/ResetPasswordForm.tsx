import { type Component, createSignal, type JSX, Show } from 'solid-js'

import { Link, useLogin, useNavigate, usePasswordReset, useTranslation } from '@molecule/app-solid'
import { getClassMap } from '@molecule/app-ui'
import { Button, FloatingInput, Icon } from '@molecule/app-ui-solid'

import { isTwoFactorChallengeError, resolveAuthError } from './errorMessage.js'
import type { TwoFactorDisplayMode } from './LoginForm.jsx'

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
   * `login` via `@molecule/app-solid`.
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
  children?: JSX.Element
}

/**
 * Composable Molecule reset-password form using `<FloatingInput>`, `<Button>`,
 * and standard `cm.auth*` layout classes, with progressive or always-visible
 * two-factor support and Back navigation.
 *
 * @param props - Component props (see {@link ResetPasswordFormProps}).
 */
export const ResetPasswordForm: Component<ResetPasswordFormProps> = (props) => {
  const cm = getClassMap()
  const { t } = useTranslation()
  const navigate = useNavigate()
  const { confirmStatus, confirmReset } = usePasswordReset()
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

  const [token, setToken] = createSignal(props.initialToken ?? '')
  const [password, setPassword] = createSignal('')
  const [twoFactorToken, setTwoFactorToken] = createSignal('')
  const [twoFactorRequired, setTwoFactorRequired] = createSignal(false)
  const [submitting, setSubmitting] = createSignal(false)
  const [completed, setCompleted] = createSignal(false)
  const [error, setError] = createSignal<string | null>(null)
  const [twoFactorInvalid, setTwoFactorInvalid] = createSignal(false)
  let twoFactorRef: HTMLInputElement | null = null

  const identifierMode = (): 'email' | 'username' => props.identifierMode ?? 'email'
  const showIdentifier = (): boolean => props.showIdentifier ?? true
  const showToken = (): boolean => props.showToken ?? true
  const minPasswordLength = (): number => props.minPasswordLength ?? 8
  const showPasswordHint = (): boolean => props.showPasswordHint ?? false
  const twoFactor = (): TwoFactorDisplayMode => props.twoFactor ?? 'progressive'
  const showBack = (): boolean => props.showBack ?? true
  const backTo = (): string => props.backTo ?? '/login'
  const redirectTo = (): string | null => (props.redirectTo === undefined ? '/' : props.redirectTo)
  const resolvedIdentifierId = (): string =>
    props.identifierId ?? (identifierMode() === 'username' ? 'reset-username' : 'reset-email')
  const isBusy = (): boolean =>
    submitting() || confirmStatus() === 'pending' || loginStatus() === 'pending'
  const showTwoFactorField = (): boolean =>
    twoFactor() === 'always' || (twoFactor() === 'progressive' && twoFactorRequired())
  const backAriaLabel = (): string => t('common.goBack', undefined, { defaultValue: 'Go back' })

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
    const trimmedToken = token().trim()
    const trimmedCode = twoFactorToken().trim()
    try {
      if (props.onSubmit) {
        const result = await props.onSubmit({
          identifier: trimmedIdentifier,
          token: trimmedToken,
          password: password(),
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
          password: password(),
          ...(trimmedCode ? { twoFactorToken: trimmedCode } : {}),
        })
        if (showIdentifier() && trimmedIdentifier) {
          const result = await login({
            email: trimmedIdentifier,
            ...(identifierMode() === 'username' ? { username: trimmedIdentifier } : {}),
            password: password(),
            ...(trimmedCode ? { twoFactorToken: trimmedCode } : {}),
          })
          await props.onSuccess?.()
          const target = redirectTo()
          if (target !== null) {
            navigate(result?.twoFactorRequired ? backTo() : target, { replace: true })
          } else {
            setCompleted(true)
          }
          return
        }
      }
      await props.onSuccess?.()
      const target = redirectTo()
      if (target !== null) {
        navigate(target, { replace: true })
      } else {
        setCompleted(true)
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
          t('auth.resetPassword.couldNotReset', undefined, {
            defaultValue: 'Could not reset password.',
          }),
          props.formatError,
        ),
      )
    } finally {
      setSubmitting(false)
    }
  }

  const renderBackControl = (): JSX.Element => (
    <Show when={showBack()}>
      <Show
        when={props.onBack}
        fallback={
          <Link
            to={backTo()}
            class={cm.cn(
              cm.button({ variant: 'solid', color: 'secondary', size: 'lg' }),
              cm.authBackButton,
            )}
            aria-label={backAriaLabel()}
          >
            <Icon name="arrow-left" size={25} />
          </Link>
        }
      >
        <Button
          type="button"
          size="lg"
          color="secondary"
          className={cm.authBackButton}
          onClick={() => props.onBack?.()}
          aria-label={backAriaLabel()}
        >
          <Icon name="arrow-left" size={25} />
        </Button>
      </Show>
    </Show>
  )

  const resolvedIdentifierPlaceholder = (): string =>
    props.identifierPlaceholder ??
    (identifierMode() === 'username'
      ? t('auth.username', undefined, { defaultValue: 'Username' })
      : t('auth.resetPassword.email', undefined, { defaultValue: 'Email' }))

  return (
    <div class={props.className} data-mol-id={props.dataMolId ?? 'reset-password-form'}>
      <Show
        when={!completed()}
        fallback={
          <>
            <p role="status" class={cm.authField}>
              {props.successMessage ??
                t('auth.resetPassword.passwordUpdated', undefined, {
                  defaultValue: 'Password updated.',
                })}
            </p>
            <Show when={showBack()}>
              <div class={cm.authButtonRow}>{renderBackControl()}</div>
            </Show>
          </>
        }
      >
        <form noValidate={props.noValidate} onSubmit={(event) => void handleSubmit(event)}>
          <Show when={showIdentifier()}>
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
          </Show>
          <Show when={showToken()}>
            <div class={cm.authField}>
              <FloatingInput
                id="reset-token"
                name="token"
                type="text"
                value={token()}
                onValueChange={setToken}
                autocomplete="one-time-code"
                required
                placeholder={
                  props.tokenPlaceholder ??
                  t('auth.resetPassword.token', undefined, { defaultValue: 'Password Reset Token' })
                }
              />
            </div>
          </Show>
          <div class={cm.authField}>
            <FloatingInput
              id={props.passwordId ?? 'reset-password'}
              name="password"
              type="password"
              value={password()}
              onValueChange={setPassword}
              autocomplete="new-password"
              autofocus={props.passwordAutoFocus || undefined}
              minLength={minPasswordLength()}
              aria-describedby={showPasswordHint() ? 'reset-password-hint' : undefined}
              required
              aria-invalid={props.invalidField === 'password' || undefined}
              placeholder={
                props.passwordPlaceholder ??
                t('auth.resetPassword.newPassword', undefined, {
                  defaultValue: 'Enter New Password',
                })
              }
            />
            <Show when={showPasswordHint()}>
              <p id="reset-password-hint" class={cm.formHint}>
                {t(
                  'forms.minLength',
                  { minLength: minPasswordLength() },
                  { defaultValue: 'Must be at least {{minLength}} characters' },
                )}
              </p>
            </Show>
          </div>
          <Show when={showTwoFactorField()}>
            <div class={cm.authField}>
              <FloatingInput
                ref={(el) => {
                  twoFactorRef = el
                }}
                id={props.twoFactorId ?? 'reset-two-factor'}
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
                placeholder={
                  props.twoFactorPlaceholder ??
                  t('auth.resetPassword.twoFactor', undefined, {
                    defaultValue: 'Two-Factor Token (If enabled)',
                  })
                }
              />
            </div>
          </Show>
          {props.children}
          <div class={cm.authButtonRow}>
            <Show when={!isBusy()}>{renderBackControl()}</Show>
            <Button
              type="submit"
              size="lg"
              color="success"
              className={isBusy() || !showBack() ? cm.authLoginSubmitFull : cm.authSubmitButton}
              disabled={isBusy()}
            >
              {isBusy()
                ? (props.submittingLabel ??
                  t('auth.resetPassword.loggingIn', undefined, { defaultValue: 'Logging in...' }))
                : (props.submitLabel ??
                  t('auth.resetPassword.submit', undefined, {
                    defaultValue: 'Set password & log in',
                  }))}
            </Button>
          </div>
          <Show when={error()}>
            <div class={cm.authFormError} role="alert" data-mol-id="reset-error">
              {error()}
            </div>
          </Show>
        </form>
      </Show>
    </div>
  )
}
