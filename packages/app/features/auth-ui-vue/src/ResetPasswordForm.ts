/**
 * Composable Molecule reset-password form for Vue apps.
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
import { Button, FloatingInput, Icon } from '@molecule/app-ui-vue'
import {
  Link,
  toChildArray,
  useLogin,
  useNavigate,
  usePasswordReset,
  useTranslation,
} from '@molecule/app-vue'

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
   * `login` via `@molecule/app-vue`.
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
  children?: VNodeChild
}

/**
 * Composable Molecule reset-password form using `<FloatingInput>`, `<Button>`,
 * and standard `cm.auth*` layout classes, with progressive or always-visible
 * two-factor support and Back navigation.
 */
export const ResetPasswordForm = defineComponent({
  name: 'ResetPasswordForm',
  props: {
    identifierMode: {
      type: String as PropType<'email' | 'username'>,
      default: 'email',
    },
    showIdentifier: {
      type: Boolean,
      default: true,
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
    showToken: {
      type: Boolean,
      default: true,
    },
    initialToken: {
      type: String,
      default: '',
    },
    tokenPlaceholder: String,
    passwordPlaceholder: String,
    passwordAutoFocus: {
      type: Boolean,
      default: false,
    },
    minPasswordLength: {
      type: Number,
      default: 8,
    },
    showPasswordHint: {
      type: Boolean,
      default: false,
    },
    twoFactor: {
      type: String as PropType<TwoFactorDisplayMode>,
      default: 'progressive',
    },
    twoFactorPlaceholder: String,
    twoFactorMaxLength: Number,
    backTo: {
      type: String,
      default: '/login',
    },
    onBack: {
      type: Function as PropType<() => void>,
      default: undefined,
    },
    showBack: {
      type: Boolean,
      default: true,
    },
    submitLabel: String,
    submittingLabel: String,
    successMessage: String,
    identifierId: String,
    passwordId: {
      type: String,
      default: 'reset-password',
    },
    twoFactorId: {
      type: String,
      default: 'reset-two-factor',
    },
    noValidate: {
      type: Boolean,
      default: false,
    },
    invalidField: {
      type: String as PropType<'identifier' | 'password' | 'twoFactor' | ''>,
      default: '',
    },
    formatError: {
      type: Function as PropType<(error: unknown) => string>,
      default: undefined,
    },
    onSubmit: {
      type: Function as PropType<
        (values: ResetPasswordFormValues) => Promise<{ twoFactorRequired?: boolean } | void>
      >,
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
      default: 'reset-password-form',
    },
    children: null,
  },
  setup(props, { slots }) {
    const cm = getClassMap()
    const { t } = useTranslation()
    const navigate = useNavigate()
    const { confirmStatus, confirmReset } = usePasswordReset()
    const { status: loginStatus, login } = useLogin()

    const uncontrolledIdentifier = ref(props.defaultIdentifier)
    const getIdentifier = (): string =>
      props.identifier !== undefined ? props.identifier : uncontrolledIdentifier.value
    const setIdentifier = (next: string): void => {
      if (props.identifier === undefined) uncontrolledIdentifier.value = next
      props.onIdentifierChange?.(next)
    }

    const token = ref(props.initialToken)
    const password = ref('')
    const twoFactorToken = ref('')
    const twoFactorRequired = ref(false)
    const submitting = ref(false)
    const completed = ref(false)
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
      if (
        submitting.value ||
        confirmStatus.value === 'pending' ||
        loginStatus.value === 'pending'
      ) {
        return
      }
      error.value = null
      twoFactorInvalid.value = false
      submitting.value = true
      const trimmedIdentifier = getIdentifier().trim()
      const trimmedToken = token.value.trim()
      const trimmedCode = twoFactorToken.value.trim()
      try {
        if (props.onSubmit) {
          const result = await props.onSubmit({
            identifier: trimmedIdentifier,
            token: trimmedToken,
            password: password.value,
            twoFactorToken: trimmedCode,
          })
          if (result?.twoFactorRequired) {
            twoFactorRequired.value = true
            twoFactorInvalid.value = true
            error.value = t('user.error.tokenRequired', undefined, {
              defaultValue: 'Token is required.',
            })
            focusTwoFactor()
            return
          }
        } else {
          await confirmReset({
            token: trimmedToken,
            password: password.value,
            ...(trimmedCode ? { twoFactorToken: trimmedCode } : {}),
          })
          if (props.showIdentifier && trimmedIdentifier) {
            const result = await login({
              email: trimmedIdentifier,
              ...(props.identifierMode === 'username' ? { username: trimmedIdentifier } : {}),
              password: password.value,
              ...(trimmedCode ? { twoFactorToken: trimmedCode } : {}),
            })
            await props.onSuccess?.()
            if (props.redirectTo !== null) {
              navigate(result?.twoFactorRequired ? props.backTo : props.redirectTo, {
                replace: true,
              })
            } else {
              completed.value = true
            }
            return
          }
        }
        await props.onSuccess?.()
        if (props.redirectTo !== null) {
          navigate(props.redirectTo, { replace: true })
        } else {
          completed.value = true
        }
      } catch (caught) {
        if (isTwoFactorChallengeError(caught) && props.twoFactor !== 'none') {
          twoFactorRequired.value = true
          twoFactorInvalid.value = true
          focusTwoFactor()
        }
        error.value = resolveAuthError(
          caught,
          t('auth.resetPassword.couldNotReset', undefined, {
            defaultValue: 'Could not reset password.',
          }),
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
        (props.identifierMode === 'username' ? 'reset-username' : 'reset-email')
      const isBusy =
        submitting.value || confirmStatus.value === 'pending' || loginStatus.value === 'pending'
      const showTwoFactorField =
        props.twoFactor === 'always' ||
        (props.twoFactor === 'progressive' && twoFactorRequired.value)
      const backAriaLabel = t('common.goBack', undefined, { defaultValue: 'Go back' })

      const renderBackControl = (): VNode | null => {
        if (!props.showBack) return null
        if (props.onBack) {
          return h(
            Button,
            {
              type: 'button',
              size: 'lg',
              color: 'secondary',
              className: cm.authBackButton,
              onClick: props.onBack,
              'aria-label': backAriaLabel,
            },
            { default: () => [h(Icon, { name: 'arrow-left', size: 25 })] },
          )
        }
        return h(
          Link,
          {
            to: props.backTo,
            class: cm.cn(
              cm.button({ variant: 'solid', color: 'secondary', size: 'lg' }),
              cm.authBackButton,
            ),
            'aria-label': backAriaLabel,
          },
          { default: () => [h(Icon, { name: 'arrow-left', size: 25 })] },
        )
      }

      if (completed.value) {
        return h('div', { class: props.className, 'data-mol-id': props.dataMolId }, [
          h(
            'p',
            { role: 'status', class: cm.authField },
            props.successMessage ??
              t('auth.resetPassword.passwordUpdated', undefined, {
                defaultValue: 'Password updated.',
              }),
          ),
          props.showBack ? h('div', { class: cm.authButtonRow }, [renderBackControl()]) : null,
        ])
      }

      const resolvedIdentifierPlaceholder =
        props.identifierPlaceholder ??
        (props.identifierMode === 'username'
          ? t('auth.username', undefined, { defaultValue: 'Username' })
          : t('auth.resetPassword.email', undefined, { defaultValue: 'Email' }))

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
            props.showIdentifier
              ? h('div', { class: cm.authField }, [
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
                ])
              : null,
            props.showToken
              ? h('div', { class: cm.authField }, [
                  h(FloatingInput, {
                    id: 'reset-token',
                    name: 'token',
                    type: 'text',
                    value: token.value,
                    onValueChange: (val: string) => {
                      token.value = val
                    },
                    autocomplete: 'one-time-code',
                    required: true,
                    placeholder:
                      props.tokenPlaceholder ??
                      t('auth.resetPassword.token', undefined, {
                        defaultValue: 'Password Reset Token',
                      }),
                  }),
                ])
              : null,
            h('div', { class: cm.authField }, [
              h(FloatingInput, {
                id: props.passwordId,
                name: 'password',
                type: 'password',
                value: password.value,
                onValueChange: (val: string) => {
                  password.value = val
                },
                autocomplete: 'new-password',
                autofocus: props.passwordAutoFocus || undefined,
                minlength: props.minPasswordLength,
                'aria-describedby': props.showPasswordHint ? 'reset-password-hint' : undefined,
                required: true,
                'aria-invalid': props.invalidField === 'password' ? 'true' : undefined,
                placeholder:
                  props.passwordPlaceholder ??
                  t('auth.resetPassword.newPassword', undefined, {
                    defaultValue: 'Enter New Password',
                  }),
              }),
              props.showPasswordHint
                ? h(
                    'p',
                    { id: 'reset-password-hint', class: cm.formHint },
                    t(
                      'forms.minLength',
                      { minLength: props.minPasswordLength },
                      { defaultValue: 'Must be at least {{minLength}} characters' },
                    ),
                  )
                : null,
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
                    placeholder:
                      props.twoFactorPlaceholder ??
                      t('auth.resetPassword.twoFactor', undefined, {
                        defaultValue: 'Two-Factor Token (If enabled)',
                      }),
                  }),
                ])
              : null,
            ...toChildArray(slots.default ? slots.default() : props.children),
            h('div', { class: cm.authButtonRow }, [
              !isBusy ? renderBackControl() : null,
              h(
                Button,
                {
                  type: 'submit',
                  size: 'lg',
                  color: 'success',
                  className:
                    isBusy || !props.showBack ? cm.authLoginSubmitFull : cm.authSubmitButton,
                  disabled: isBusy,
                },
                {
                  default: () => [
                    isBusy
                      ? (props.submittingLabel ??
                        t('auth.resetPassword.loggingIn', undefined, {
                          defaultValue: 'Logging in...',
                        }))
                      : (props.submitLabel ??
                        t('auth.resetPassword.submit', undefined, {
                          defaultValue: 'Set password & log in',
                        })),
                  ],
                },
              ),
            ]),
            error.value
              ? h(
                  'div',
                  { class: cm.authFormError, role: 'alert', 'data-mol-id': 'reset-error' },
                  error.value,
                )
              : null,
          ],
        ),
      ])
    }
  },
})
