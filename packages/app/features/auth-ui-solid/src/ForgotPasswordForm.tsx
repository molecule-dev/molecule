import { type Component, createSignal, type JSX, Show } from 'solid-js'

import { Link, usePasswordReset, useTranslation } from '@molecule/app-solid'
import { getClassMap } from '@molecule/app-ui'
import { Button, FloatingInput, Icon } from '@molecule/app-ui-solid'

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
   * Custom submit handler. When omitted, submits through `@molecule/app-solid`'s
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
  children?: JSX.Element
}

/**
 * Composable Molecule forgot-password form using `<FloatingInput>`, `<Button>`,
 * and standard `cm.auth*` layout classes, with a Back button before and after
 * submission so users are never stranded.
 *
 * @param props - Component props (see {@link ForgotPasswordFormProps}).
 */
export const ForgotPasswordForm: Component<ForgotPasswordFormProps> = (props) => {
  const cm = getClassMap()
  const { t } = useTranslation()
  const { requestStatus, requestReset } = usePasswordReset()

  const [uncontrolledIdentifier, setUncontrolledIdentifier] = createSignal(
    props.defaultIdentifier ?? '',
  )
  const identifier = (): string =>
    props.identifier !== undefined ? props.identifier : uncontrolledIdentifier()
  const setIdentifier = (next: string): void => {
    if (props.identifier === undefined) setUncontrolledIdentifier(next)
    props.onIdentifierChange?.(next)
  }

  const [submitting, setSubmitting] = createSignal(false)
  const [submitted, setSubmitted] = createSignal(false)
  const [error, setError] = createSignal<string | null>(null)

  const identifierMode = (): 'email' | 'username' => props.identifierMode ?? 'email'
  const identifierRequired = (): boolean => props.identifierRequired ?? true
  const showBack = (): boolean => props.showBack ?? true
  const showContinue = (): boolean => props.showContinue ?? true
  const resolvedIdentifierId = (): string =>
    props.identifierId ?? (identifierMode() === 'username' ? 'forgot-username' : 'forgot-email')
  const isBusy = (): boolean => submitting() || requestStatus() === 'pending'
  const backAriaLabel = (): string => t('common.goBack', undefined, { defaultValue: 'Go back' })

  const handleSubmit = async (event: SubmitEvent): Promise<void> => {
    event.preventDefault()
    if (isBusy()) return
    setError(null)
    setSubmitting(true)
    const trimmedIdentifier = identifier().trim()
    try {
      if (props.onSubmit) {
        await props.onSubmit({ identifier: trimmedIdentifier })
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
            to={props.backTo ?? '/login'}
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

  const resolvedPlaceholder = (): string =>
    props.identifierPlaceholder ??
    (identifierMode() === 'username'
      ? t('auth.username', undefined, { defaultValue: 'Username' })
      : t('auth.forgotPassword.email', undefined, { defaultValue: 'Email' }))

  return (
    <div class={props.className} data-mol-id={props.dataMolId ?? 'forgot-password-form'}>
      <Show
        when={!submitted()}
        fallback={
          <>
            <p role="status" class={cm.authField}>
              {props.successMessage ??
                t('auth.forgotPassword.success', undefined, {
                  defaultValue:
                    'If an account with that email exists, a password reset link has been sent.',
                })}
            </p>
            <Show when={showBack() || showContinue()}>
              <div class={cm.authButtonRow}>
                {renderBackControl()}
                <Show when={showContinue()}>
                  <Link
                    to={props.continueTo ?? '/reset-password'}
                    class={cm.cn(
                      cm.button({ variant: 'solid', color: 'primary', size: 'lg' }),
                      showBack() ? cm.authSubmitButton : cm.authLoginSubmitFull,
                    )}
                  >
                    {t('common.continue', undefined, { defaultValue: 'Continue' })}
                    <Icon name="arrow-right" size={20} className={cm.authArrowIcon} />
                  </Link>
                </Show>
              </div>
            </Show>
          </>
        }
      >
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
              required={identifierRequired()}
              placeholder={resolvedPlaceholder()}
            />
          </div>
          {props.children}
          <div class={cm.authButtonRow}>
            <Show when={!isBusy()}>{renderBackControl()}</Show>
            <Button
              type="submit"
              size="lg"
              color="primary"
              className={isBusy() || !showBack() ? cm.authLoginSubmitFull : cm.authSubmitButton}
              disabled={isBusy()}
            >
              {isBusy()
                ? (props.submittingLabel ??
                  t('auth.forgotPassword.submitting', undefined, {
                    defaultValue: 'Submitting...',
                  }))
                : (props.submitLabel ?? t('common.submit', undefined, { defaultValue: 'Submit' }))}
            </Button>
          </div>
          <Show when={error()}>
            <div class={cm.authFormError} role="alert" data-mol-id="forgot-error">
              {error()}
            </div>
          </Show>
        </form>
      </Show>
    </div>
  )
}
