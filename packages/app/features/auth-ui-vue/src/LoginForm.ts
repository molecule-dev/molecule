/**
 * Composable Molecule login form for Vue apps.
 *
 * @module
 */
import {
  type ComponentPublicInstance,
  defineComponent,
  h,
  type PropType,
  ref,
  type VNode,
  type VNodeChild,
} from 'vue'

import { getClassMap } from '@molecule/app-ui'
import { Button, FloatingInput } from '@molecule/app-ui-vue'
import { Link, toChildArray, useLogin, useNavigate, useTranslation } from '@molecule/app-vue'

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
   * Custom submit handler. When omitted, submits through `@molecule/app-vue`'s
   * `useLogin()` composable.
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
  children?: VNodeChild
}

/**
 * Composable Molecule login form using `<FloatingInput>`, `<Button>`, and the
 * standard `cm.auth*` ClassMap tokens (`primary` Sign Up + `success` Log In,
 * busy-state submit expansion, and progressive or always-visible 2FA).
 */
export const LoginForm = defineComponent({
  name: 'LoginForm',
  props: {
    identifierMode: {
      type: String as PropType<'email' | 'username'>,
      default: 'email',
    },
    identifier: {
      type: String,
      default: undefined,
    },
    defaultIdentifier: {
      type: String,
      default: '',
    },
    onIdentifierChange: {
      type: Function as PropType<(value: string) => void>,
      default: undefined,
    },
    onIdentifierBlur: {
      type: Function as PropType<() => void>,
      default: undefined,
    },
    identifierPlaceholder: String,
    identifierAutoFocus: {
      type: Boolean,
      default: false,
    },
    passwordPlaceholder: String,
    passwordAutoFocus: {
      type: Boolean,
      default: false,
    },
    twoFactor: {
      type: String as PropType<TwoFactorDisplayMode>,
      default: 'progressive',
    },
    twoFactorPlaceholder: String,
    twoFactorMaxLength: Number,
    signUpTo: {
      type: String,
      default: '/signup',
    },
    onSignUp: {
      type: Function as PropType<() => void>,
      default: undefined,
    },
    signUpLabel: String,
    showSignUp: {
      type: Boolean,
      default: true,
    },
    forgotPasswordTo: {
      type: String,
      default: '/forgot-password',
    },
    onForgotPassword: {
      type: Function as PropType<() => void>,
      default: undefined,
    },
    forgotPasswordLabel: String,
    showForgotPassword: {
      type: Boolean,
      default: true,
    },
    submitLabel: String,
    submittingLabel: String,
    submitDisabled: {
      type: Boolean,
      default: false,
    },
    identifierId: String,
    passwordId: {
      type: String,
      default: 'login-password',
    },
    twoFactorId: {
      type: String,
      default: 'login-two-factor',
    },
    noValidate: {
      type: Boolean,
      default: false,
    },
    invalidField: {
      type: String as PropType<'identifier' | 'password' | 'twoFactor' | ''>,
      default: '',
    },
    externalError: {
      type: String as PropType<string | null>,
      default: null,
    },
    formatError: {
      type: Function as PropType<(error: unknown) => string>,
      default: undefined,
    },
    onSubmit: {
      type: Function as PropType<(values: LoginFormValues) => Promise<LoginFormResult | void>>,
      default: undefined,
    },
    onSuccess: {
      type: Function as PropType<() => void | Promise<void>>,
      default: undefined,
    },
    redirectTo: {
      type: String as PropType<string | null>,
      default: '/',
    },
    className: String,
    dataMolId: {
      type: String,
      default: 'login-form',
    },
    children: null,
  },
  setup(props, { slots }) {
    const cm = getClassMap()
    const { t } = useTranslation()
    const navigate = useNavigate()
    const { status: loginStatus, login } = useLogin()

    const uncontrolledIdentifier = ref(props.defaultIdentifier)
    const getIdentifier = (): string =>
      props.identifier !== undefined ? props.identifier : uncontrolledIdentifier.value
    const setIdentifier = (next: string): void => {
      if (props.identifier === undefined) uncontrolledIdentifier.value = next
      props.onIdentifierChange?.(next)
    }

    const password = ref('')
    const twoFactorToken = ref('')
    const twoFactorRequired = ref(false)
    const submitting = ref(false)
    const error = ref<string | null>(null)
    const twoFactorInvalid = ref(false)
    const twoFactorRef = ref<HTMLInputElement | null>(null)

    const setTwoFactorRef = (node: Element | ComponentPublicInstance | null): void => {
      const el = node && '$el' in node ? node.$el : node
      twoFactorRef.value = el instanceof HTMLInputElement ? el : null
    }

    const focusTwoFactor = (): void => {
      if (twoFactorRef.value) {
        twoFactorRef.value.focus()
        return
      }
      if (typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function') {
        window.requestAnimationFrame(() => twoFactorRef.value?.focus())
      }
    }

    const handleSubmit = async (event: Event): Promise<void> => {
      event.preventDefault()
      if (submitting.value || loginStatus.value === 'pending') return
      error.value = null
      twoFactorInvalid.value = false
      submitting.value = true
      const trimmedIdentifier = getIdentifier().trim()
      const trimmedToken = twoFactorToken.value.trim()
      try {
        let result: LoginFormResult | void
        if (props.onSubmit) {
          result = await props.onSubmit({
            identifier: trimmedIdentifier,
            password: password.value,
            twoFactorToken: trimmedToken,
          })
        } else {
          const credentials = {
            email: trimmedIdentifier,
            ...(props.identifierMode === 'username' ? { username: trimmedIdentifier } : {}),
            password: password.value,
            ...(trimmedToken ? { twoFactorToken: trimmedToken } : {}),
          }
          result = await login(credentials)
        }
        if (result?.twoFactorRequired) {
          twoFactorRequired.value = true
          twoFactorInvalid.value = true
          error.value = t('user.error.tokenRequired', undefined, {
            defaultValue: 'Token is required.',
          })
          focusTwoFactor()
          return
        }
        await props.onSuccess?.()
        if (props.redirectTo !== null) {
          navigate(props.redirectTo, { replace: true })
        }
      } catch (caught) {
        if (isTwoFactorChallengeError(caught) && props.twoFactor !== 'none') {
          twoFactorRequired.value = true
          twoFactorInvalid.value = true
          focusTwoFactor()
        }
        error.value = resolveAuthError(
          caught,
          t('auth.error.loginFailed', undefined, { defaultValue: 'Login failed' }),
          props.formatError,
        )
      } finally {
        submitting.value = false
      }
    }

    return (): VNode => {
      const identifier = getIdentifier()
      const resolvedIdentifierId =
        props.identifierId ??
        (props.identifierMode === 'username' ? 'login-username' : 'login-email')
      const isBusy = submitting.value || loginStatus.value === 'pending'
      const showTwoFactorField =
        props.twoFactor === 'always' ||
        (props.twoFactor === 'progressive' && twoFactorRequired.value)

      const resolvedIdentifierPlaceholder =
        props.identifierPlaceholder ??
        (props.identifierMode === 'username'
          ? t('auth.username', undefined, { defaultValue: 'Username' })
          : t('auth.login.email', undefined, { defaultValue: 'Email' }))
      const resolvedPasswordPlaceholder =
        props.passwordPlaceholder ??
        t('auth.login.password', undefined, { defaultValue: 'Password' })
      const resolvedTwoFactorPlaceholder =
        props.twoFactorPlaceholder ??
        t('auth.login.twoFactor', undefined, { defaultValue: 'Two-Factor Token (If enabled)' })
      const displayError = error.value || props.externalError

      return h('div', { class: props.className, 'data-mol-id': props.dataMolId }, [
        h(
          'form',
          {
            novalidate: props.noValidate || undefined,
            onSubmit: (event: Event) => {
              void handleSubmit(event)
            },
          },
          [
            h('div', { class: cm.authField }, [
              h(FloatingInput, {
                id: resolvedIdentifierId,
                name: props.identifierMode === 'username' ? 'username' : 'email',
                type: props.identifierMode === 'username' ? 'text' : 'email',
                value: identifier,
                onValueChange: setIdentifier,
                onBlur: props.onIdentifierBlur,
                autocomplete: props.identifierMode === 'username' ? 'username' : 'email',
                autofocus: props.identifierAutoFocus || undefined,
                required: true,
                'aria-invalid': props.invalidField === 'identifier' ? 'true' : undefined,
                placeholder: resolvedIdentifierPlaceholder,
              }),
            ]),
            h('div', { class: cm.authField }, [
              h(FloatingInput, {
                id: props.passwordId,
                name: 'password',
                type: 'password',
                value: password.value,
                onValueChange: (val: string) => {
                  password.value = val
                },
                autocomplete: 'current-password',
                autofocus: props.passwordAutoFocus || undefined,
                required: true,
                'aria-invalid': props.invalidField === 'password' ? 'true' : undefined,
                placeholder: resolvedPasswordPlaceholder,
              }),
            ]),
            showTwoFactorField
              ? h('div', { class: cm.authField }, [
                  h(FloatingInput, {
                    ref: setTwoFactorRef,
                    id: props.twoFactorId,
                    name: 'twoFactorToken',
                    type: 'text',
                    inputmode:
                      props.twoFactorMaxLength && props.twoFactorMaxLength > 10
                        ? undefined
                        : 'numeric',
                    maxlength: props.twoFactorMaxLength,
                    value: twoFactorToken.value,
                    onValueChange: (val: string) => {
                      twoFactorToken.value = val
                    },
                    autocomplete: 'one-time-code',
                    required:
                      (props.twoFactor === 'progressive' && twoFactorRequired.value) || undefined,
                    'aria-invalid':
                      props.invalidField === 'twoFactor' || twoFactorInvalid.value
                        ? 'true'
                        : undefined,
                    placeholder: resolvedTwoFactorPlaceholder,
                  }),
                ])
              : null,
            h('div', { class: cm.authButtonRow }, [
              props.showSignUp && !isBusy
                ? props.onSignUp
                  ? h(
                      Button,
                      {
                        type: 'button',
                        size: 'lg',
                        color: 'primary',
                        className: cm.authLoginSignup,
                        onClick: props.onSignUp,
                      },
                      {
                        default: () => [
                          props.signUpLabel ??
                            t('auth.login.signUp', undefined, { defaultValue: 'Sign up' }),
                        ],
                      },
                    )
                  : h(
                      Link,
                      {
                        to: props.signUpTo,
                        class: cm.cn(
                          cm.button({ variant: 'solid', color: 'primary', size: 'lg' }),
                          cm.authLoginSignup,
                        ),
                      },
                      {
                        default: () => [
                          props.signUpLabel ??
                            t('auth.login.signUp', undefined, { defaultValue: 'Sign up' }),
                        ],
                      },
                    )
                : null,
              h(
                Button,
                {
                  type: 'submit',
                  size: 'lg',
                  color: 'success',
                  className:
                    isBusy || !props.showSignUp ? cm.authLoginSubmitFull : cm.authLoginSubmit,
                  disabled: isBusy || props.submitDisabled,
                },
                {
                  default: () => [
                    isBusy
                      ? (props.submittingLabel ??
                        t('auth.login.loggingIn', undefined, { defaultValue: 'Logging in...' }))
                      : (props.submitLabel ??
                        t('auth.login.logIn', undefined, { defaultValue: 'Log in' })),
                  ],
                },
              ),
            ]),
            displayError
              ? h(
                  'div',
                  { class: cm.authFormError, role: 'alert', 'data-mol-id': 'login-error' },
                  displayError,
                )
              : null,
          ],
        ),
        props.showForgotPassword
          ? h('div', { class: cm.authAfterSubmit }, [
              props.onForgotPassword
                ? h(
                    'button',
                    {
                      type: 'button',
                      onClick: props.onForgotPassword,
                      class: cm.forgotPasswordLink,
                    },
                    props.forgotPasswordLabel ??
                      t('auth.login.forgotPassword', undefined, {
                        defaultValue: 'Forgot password?',
                      }),
                  )
                : h(
                    Link,
                    { to: props.forgotPasswordTo, class: cm.forgotPasswordLink },
                    {
                      default: () => [
                        props.forgotPasswordLabel ??
                          t('auth.login.forgotPassword', undefined, {
                            defaultValue: 'Forgot password?',
                          }),
                      ],
                    },
                  ),
            ])
          : null,
        ...toChildArray(slots.default ? slots.default() : props.children),
      ])
    }
  },
})
