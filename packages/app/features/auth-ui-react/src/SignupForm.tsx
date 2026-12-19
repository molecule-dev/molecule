import { type JSX, type ReactNode, useState } from 'react'

import { useNavigate, useSignup, useTranslation } from '@molecule/app-react'
import { getClassMap, type KitEvent } from '@molecule/app-ui'
import { Button, FloatingInput, Icon } from '@molecule/app-ui-react'
import { Box, FormArea, Link, Text } from '@molecule/app-ui-react/elements'

import { resolveAuthError } from './errorMessage.js'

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
   * Custom submit handler. When omitted, submits through `@molecule/app-react`'s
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
   * Composable extra fields or widgets rendered inside the form right before
   * the button row (e.g. plan `<Select>`, first/last name `<FloatingInput>`,
   * backup email, or captcha gate).
   */
  children?: ReactNode
}

/**
 * Composable Molecule signup form using `<FloatingInput>`, `<Button>`, and the
 * standard `cm.auth*` ClassMap tokens (`secondary` Back arrow + `primary` Sign
 * Up, busy-state submit expansion, and composable `children` for app-specific
 * fields).
 *
 * @param props - Component props (see {@link SignupFormProps}).
 */
export function SignupForm({
  identifierMode = 'email',
  identifier: identifierProp,
  defaultIdentifier = '',
  onIdentifierChange,
  onIdentifierBlur,
  identifierPlaceholder,
  identifierAutoFocus = false,
  passwordPlaceholder,
  passwordAutoFocus = false,
  minPasswordLength = 8,
  showPasswordHint = false,
  showName = true,
  namePlaceholder,
  backTo = '/login',
  onBack,
  showBack = true,
  submitLabel,
  submittingLabel,
  submitDisabled = false,
  identifierId,
  passwordId = 'signup-password',
  noValidate = false,
  invalidField = '',
  externalError = null,
  formatError,
  onSubmit,
  onSuccess,
  redirectTo = '/',
  className,
  dataMolId = 'signup-form',
  children,
}: SignupFormProps): JSX.Element {
  const cm = getClassMap()
  const { t } = useTranslation()
  const navigate = useNavigate()
  const { status: signupStatus, signup } = useSignup()

  const [uncontrolledIdentifier, setUncontrolledIdentifier] = useState(defaultIdentifier)
  const identifier = identifierProp !== undefined ? identifierProp : uncontrolledIdentifier
  const setIdentifier = (next: string): void => {
    if (identifierProp === undefined) setUncontrolledIdentifier(next)
    onIdentifierChange?.(next)
  }

  const [password, setPassword] = useState('')
  const [name, setName] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const resolvedIdentifierId =
    identifierId ?? (identifierMode === 'username' ? 'signup-username' : 'signup-email')
  const isBusy = submitting || signupStatus === 'pending'

  const handleSubmit = async (event: KitEvent): Promise<void> => {
    event.preventDefault()
    if (isBusy) return
    setError(null)
    setSubmitting(true)
    const trimmedIdentifier = identifier.trim()
    const trimmedName = name.trim()
    try {
      if (onSubmit) {
        await onSubmit({
          identifier: trimmedIdentifier,
          password,
          name: trimmedName,
        })
      } else {
        await signup({
          email: trimmedIdentifier,
          password,
          name: trimmedName || undefined,
        })
      }
      await onSuccess?.()
      if (redirectTo !== null) {
        navigate(redirectTo, { replace: true })
      }
    } catch (caught) {
      setError(
        resolveAuthError(
          caught,
          t('auth.error.registrationFailed', undefined, {
            defaultValue: 'Registration failed',
          }),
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
      : t('auth.signup.email', undefined, { defaultValue: 'Email (Required)' }))
  const resolvedPasswordPlaceholder =
    passwordPlaceholder ??
    t('auth.signup.password', undefined, { defaultValue: 'Password (Required)' })
  const resolvedNamePlaceholder =
    namePlaceholder ?? t('auth.signup.name', undefined, { defaultValue: 'Name (optional)' })
  const backAriaLabel = t('common.goBack', undefined, { defaultValue: 'Go back' })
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
            autoComplete="new-password"
            autoFocus={passwordAutoFocus}
            minLength={minPasswordLength}
            aria-describedby={showPasswordHint ? 'signup-password-hint' : undefined}
            required
            aria-invalid={invalidField === 'password' || undefined}
            placeholder={resolvedPasswordPlaceholder}
          />
          {showPasswordHint ? (
            <Text as="p" id="signup-password-hint" className={cm.formHint}>
              {t(
                'forms.minLength',
                { minLength: minPasswordLength },
                { defaultValue: 'Must be at least {{minLength}} characters' },
              )}
            </Text>
          ) : null}
        </Box>
        {showName ? (
          <Box as="div" className={cm.authField}>
            <FloatingInput
              id="signup-name"
              name="name"
              type="text"
              value={name}
              onValueChange={setName}
              autoComplete="name"
              placeholder={resolvedNamePlaceholder}
            />
          </Box>
        ) : null}
        {children}
        <Box as="div" className={cm.authButtonRow}>
          {showBack && !isBusy ? (
            onBack ? (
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
            ) : (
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
          ) : null}
          <Button
            type="submit"
            size="lg"
            color="primary"
            className={isBusy || !showBack ? cm.authLoginSubmitFull : cm.authSubmitButton}
            disabled={isBusy || submitDisabled}
          >
            {isBusy
              ? (submittingLabel ??
                t('auth.signup.signingUp', undefined, { defaultValue: 'Signing up...' }))
              : (submitLabel ?? t('auth.signup.signUp', undefined, { defaultValue: 'Sign up' }))}
          </Button>
        </Box>
        {displayError ? (
          <Box as="div" className={cm.authFormError} role="alert" data-mol-id="signup-error">
            {displayError}
          </Box>
        ) : null}
      </FormArea>
    </Box>
  )
}
