import { type JSX, type ReactNode, useState } from 'react'

import { usePasswordReset, useTranslation } from '@molecule/app-react'
import { getClassMap, type KitEvent } from '@molecule/app-ui'
import { Button, FloatingInput, Icon } from '@molecule/app-ui-react'
import { Box, FormArea, Link, Text } from '@molecule/app-ui-react/elements'

import { resolveAuthError } from './errorMessage.js'

/** Values passed to {@link ForgotPasswordFormProps.onSubmit}. */
export interface ForgotPasswordFormValues {
  /** Trimmed identifier (email or username depending on `identifierMode`). */
  identifier: string
}

/** Props for {@link ForgotPasswordForm}. */
export interface ForgotPasswordFormProps {
  /** Whether the primary field is an `'email'` (default) or `'username'`. */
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
   * Custom submit handler. When omitted, submits through `@molecule/app-react`'s
   * `usePasswordReset().requestReset({ email: identifier })`.
   */
  onSubmit?: (values: ForgotPasswordFormValues) => Promise<void>
  /** Extra classes merged onto the outer wrapper. */
  className?: string
  /** Optional `data-mol-id` attribute on the outer wrapper. */
  dataMolId?: string
  /**
   * Composable extra fields rendered inside the form before the button row
   * (e.g. an alternate backup-email `<FloatingInput>`).
   */
  children?: ReactNode
}

/**
 * Composable Molecule forgot-password form using `<FloatingInput>`, `<Button>`,
 * and standard `cm.auth*` layout classes, with a Back button before and after
 * submission so users are never stranded.
 *
 * @param props - Component props (see {@link ForgotPasswordFormProps}).
 */
export function ForgotPasswordForm({
  identifierMode = 'email',
  identifier: identifierProp,
  defaultIdentifier = '',
  onIdentifierChange,
  onIdentifierBlur,
  identifierPlaceholder,
  identifierRequired = true,
  identifierAutoFocus = false,
  backTo = '/login',
  onBack,
  showBack = true,
  continueTo = '/reset-password',
  showContinue = true,
  submitLabel,
  submittingLabel,
  successMessage,
  identifierId,
  noValidate = false,
  formatError,
  onSubmit,
  className,
  dataMolId = 'forgot-password-form',
  children,
}: ForgotPasswordFormProps): JSX.Element {
  const cm = getClassMap()
  const { t } = useTranslation()
  const { requestStatus, requestReset } = usePasswordReset()

  const [uncontrolledIdentifier, setUncontrolledIdentifier] = useState(defaultIdentifier)
  const identifier = identifierProp !== undefined ? identifierProp : uncontrolledIdentifier
  const setIdentifier = (next: string): void => {
    if (identifierProp === undefined) setUncontrolledIdentifier(next)
    onIdentifierChange?.(next)
  }

  const [submitting, setSubmitting] = useState(false)
  const [submitted, setSubmitted] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const resolvedIdentifierId =
    identifierId ?? (identifierMode === 'username' ? 'forgot-username' : 'forgot-email')
  const isBusy = submitting || requestStatus === 'pending'
  const backAriaLabel = t('common.goBack', undefined, { defaultValue: 'Go back' })

  const handleSubmit = async (event: KitEvent): Promise<void> => {
    event.preventDefault()
    if (isBusy) return
    setError(null)
    setSubmitting(true)
    const trimmedIdentifier = identifier.trim()
    try {
      if (onSubmit) {
        await onSubmit({ identifier: trimmedIdentifier })
      } else {
        await requestReset({ email: trimmedIdentifier })
      }
      setSubmitted(true)
    } catch (caught) {
      setError(
        resolveAuthError(
          caught,
          t('auth.forgotPassword.couldNotSendResetLink', undefined, {
            defaultValue: 'Could not send reset link.',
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

  if (submitted) {
    return (
      <Box as="div" className={className} data-mol-id={dataMolId}>
        <Text as="p" role="status" className={cm.authField}>
          {successMessage ??
            t('auth.forgotPassword.success', undefined, {
              defaultValue:
                'If an account with that email exists, a password reset link has been sent.',
            })}
        </Text>
        {showBack || showContinue ? (
          <Box as="div" className={cm.authButtonRow}>
            {renderBackControl()}
            {showContinue ? (
              <Link
                to={continueTo}
                className={cm.cn(
                  cm.button({ variant: 'solid', color: 'primary', size: 'lg' }),
                  showBack ? cm.authSubmitButton : cm.authLoginSubmitFull,
                )}
              >
                {t('common.continue', undefined, { defaultValue: 'Continue' })}
                <Icon name="arrow-right" size={20} className={cm.authArrowIcon} />
              </Link>
            ) : null}
          </Box>
        ) : null}
      </Box>
    )
  }

  const resolvedPlaceholder =
    identifierPlaceholder ??
    (identifierMode === 'username'
      ? t('auth.username', undefined, { defaultValue: 'Username' })
      : t('auth.forgotPassword.email', undefined, { defaultValue: 'Email' }))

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
            required={identifierRequired}
            placeholder={resolvedPlaceholder}
          />
        </Box>
        {children}
        <Box as="div" className={cm.authButtonRow}>
          {!isBusy ? renderBackControl() : null}
          <Button
            type="submit"
            size="lg"
            color="primary"
            className={isBusy || !showBack ? cm.authLoginSubmitFull : cm.authSubmitButton}
            disabled={isBusy}
          >
            {isBusy
              ? (submittingLabel ??
                t('auth.forgotPassword.submitting', undefined, { defaultValue: 'Submitting...' }))
              : (submitLabel ?? t('common.submit', undefined, { defaultValue: 'Submit' }))}
          </Button>
        </Box>
        {error ? (
          <Box as="div" className={cm.authFormError} role="alert" data-mol-id="forgot-error">
            {error}
          </Box>
        ) : null}
      </FormArea>
    </Box>
  )
}
