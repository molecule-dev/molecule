import { type Component, createSignal, type JSX, Show } from 'solid-js'

import { Link, useNavigate, useSignup, useTranslation } from '@molecule/app-solid'
import { getClassMap } from '@molecule/app-ui'
import { Button, FloatingInput, Icon } from '@molecule/app-ui-solid'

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
   * Custom submit handler. When omitted, submits through `@molecule/app-solid`'s
   * `useSignup()` primitive.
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
  children?: JSX.Element
}

/**
 * Composable Molecule signup form using `<FloatingInput>`, `<Button>`, and the
 * standard `cm.auth*` ClassMap tokens (`secondary` Back arrow + `primary` Sign
 * Up, busy-state submit expansion, and composable `children` for app-specific
 * fields).
 *
 * @param props - Component props (see {@link SignupFormProps}).
 */
export const SignupForm: Component<SignupFormProps> = (props) => {
  const cm = getClassMap()
  const { t } = useTranslation()
  const navigate = useNavigate()
  const { status: signupStatus, signup } = useSignup()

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
  const [name, setName] = createSignal('')
  const [submitting, setSubmitting] = createSignal(false)
  const [error, setError] = createSignal<string | null>(null)

  const identifierMode = (): 'email' | 'username' => props.identifierMode ?? 'email'
  const minPasswordLength = (): number => props.minPasswordLength ?? 8
  const showPasswordHint = (): boolean => props.showPasswordHint ?? false
  const showName = (): boolean => props.showName ?? true
  const showBack = (): boolean => props.showBack ?? true
  const redirectTo = (): string | null => (props.redirectTo === undefined ? '/' : props.redirectTo)
  const resolvedIdentifierId = (): string =>
    props.identifierId ?? (identifierMode() === 'username' ? 'signup-username' : 'signup-email')
  const isBusy = (): boolean => submitting() || signupStatus() === 'pending'

  const handleSubmit = async (event: SubmitEvent): Promise<void> => {
    event.preventDefault()
    if (isBusy()) return
    setError(null)
    setSubmitting(true)
    const trimmedIdentifier = identifier().trim()
    const trimmedName = name().trim()
    try {
      if (props.onSubmit) {
        await props.onSubmit({
          identifier: trimmedIdentifier,
          password: password(),
          name: trimmedName,
        })
      } else {
        await signup({
          email: trimmedIdentifier,
          password: password(),
          name: trimmedName || undefined,
        })
      }
      await props.onSuccess?.()
      const target = redirectTo()
      if (target !== null) {
        navigate(target, { replace: true })
      }
    } catch (caught) {
      setError(
        resolveAuthError(
          caught,
          t('auth.error.registrationFailed', undefined, {
            defaultValue: 'Registration failed',
          }),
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
      : t('auth.signup.email', undefined, { defaultValue: 'Email (Required)' }))
  const resolvedPasswordPlaceholder = (): string =>
    props.passwordPlaceholder ??
    t('auth.signup.password', undefined, { defaultValue: 'Password (Required)' })
  const resolvedNamePlaceholder = (): string =>
    props.namePlaceholder ?? t('auth.signup.name', undefined, { defaultValue: 'Name (optional)' })
  const backAriaLabel = (): string => t('common.goBack', undefined, { defaultValue: 'Go back' })
  const displayError = (): string | null => error() || props.externalError || null

  return (
    <div class={props.className} data-mol-id={props.dataMolId ?? 'signup-form'}>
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
            id={props.passwordId ?? 'signup-password'}
            name="password"
            type="password"
            value={password()}
            onValueChange={setPassword}
            autocomplete="new-password"
            autofocus={props.passwordAutoFocus || undefined}
            minLength={minPasswordLength()}
            aria-describedby={showPasswordHint() ? 'signup-password-hint' : undefined}
            required
            aria-invalid={props.invalidField === 'password' || undefined}
            placeholder={resolvedPasswordPlaceholder()}
          />
          <Show when={showPasswordHint()}>
            <p id="signup-password-hint" class={cm.formHint}>
              {t(
                'forms.minLength',
                { minLength: minPasswordLength() },
                { defaultValue: 'Must be at least {{minLength}} characters' },
              )}
            </p>
          </Show>
        </div>
        <Show when={showName()}>
          <div class={cm.authField}>
            <FloatingInput
              id="signup-name"
              name="name"
              type="text"
              value={name()}
              onValueChange={setName}
              autocomplete="name"
              placeholder={resolvedNamePlaceholder()}
            />
          </div>
        </Show>
        {props.children}
        <div class={cm.authButtonRow}>
          <Show when={showBack() && !isBusy()}>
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
          <Button
            type="submit"
            size="lg"
            color="primary"
            className={isBusy() || !showBack() ? cm.authLoginSubmitFull : cm.authSubmitButton}
            disabled={isBusy() || props.submitDisabled}
          >
            {isBusy()
              ? (props.submittingLabel ??
                t('auth.signup.signingUp', undefined, { defaultValue: 'Signing up...' }))
              : (props.submitLabel ??
                t('auth.signup.signUp', undefined, { defaultValue: 'Sign up' }))}
          </Button>
        </div>
        <Show when={displayError()}>
          <div class={cm.authFormError} role="alert" data-mol-id="signup-error">
            {displayError()}
          </div>
        </Show>
      </form>
    </div>
  )
}
