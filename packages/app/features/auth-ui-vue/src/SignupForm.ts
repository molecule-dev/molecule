/**
 * Composable Molecule signup form for Vue apps.
 *
 * @module
 */
import { defineComponent, h, type PropType, ref, type VNode, type VNodeChild } from 'vue'

import { getClassMap } from '@molecule/app-ui'
import { Button, FloatingInput, Icon } from '@molecule/app-ui-vue'
import { Link, toChildArray, useNavigate, useSignup, useTranslation } from '@molecule/app-vue'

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
   * Custom submit handler. When omitted, submits through `@molecule/app-vue`'s
   * `useSignup()` composable.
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
  children?: VNodeChild
}

/**
 * Composable Molecule signup form using `<FloatingInput>`, `<Button>`, and the
 * standard `cm.auth*` ClassMap tokens (`secondary` Back arrow + `primary` Sign
 * Up, busy-state submit expansion, and composable `children`/default slot for
 * app-specific fields).
 */
export const SignupForm = defineComponent({
  name: 'SignupForm',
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
    minPasswordLength: {
      type: Number,
      default: 8,
    },
    showPasswordHint: {
      type: Boolean,
      default: false,
    },
    showName: {
      type: Boolean,
      default: true,
    },
    namePlaceholder: String,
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
    submitDisabled: {
      type: Boolean,
      default: false,
    },
    identifierId: String,
    passwordId: {
      type: String,
      default: 'signup-password',
    },
    noValidate: {
      type: Boolean,
      default: false,
    },
    invalidField: {
      type: String as PropType<'identifier' | 'password' | 'name' | ''>,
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
      type: Function as PropType<(values: SignupFormValues) => Promise<void>>,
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
      default: 'signup-form',
    },
    children: null,
  },
  setup(props, { slots }) {
    const cm = getClassMap()
    const { t } = useTranslation()
    const navigate = useNavigate()
    const { status: signupStatus, signup } = useSignup()

    const uncontrolledIdentifier = ref(props.defaultIdentifier)
    const getIdentifier = (): string =>
      props.identifier !== undefined ? props.identifier : uncontrolledIdentifier.value
    const setIdentifier = (next: string): void => {
      if (props.identifier === undefined) uncontrolledIdentifier.value = next
      props.onIdentifierChange?.(next)
    }

    const password = ref('')
    const name = ref('')
    const submitting = ref(false)
    const error = ref<string | null>(null)

    const handleSubmit = async (event: Event): Promise<void> => {
      event.preventDefault()
      if (submitting.value || signupStatus.value === 'pending') return
      error.value = null
      submitting.value = true
      const trimmedIdentifier = getIdentifier().trim()
      const trimmedName = name.value.trim()
      try {
        if (props.onSubmit) {
          await props.onSubmit({
            identifier: trimmedIdentifier,
            password: password.value,
            name: trimmedName,
          })
        } else {
          await signup({
            email: trimmedIdentifier,
            password: password.value,
            name: trimmedName || undefined,
          })
        }
        await props.onSuccess?.()
        if (props.redirectTo !== null) {
          navigate(props.redirectTo, { replace: true })
        }
      } catch (caught) {
        error.value = resolveAuthError(
          caught,
          t('auth.error.registrationFailed', undefined, {
            defaultValue: 'Registration failed',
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
        (props.identifierMode === 'username' ? 'signup-username' : 'signup-email')
      const isBusy = submitting.value || signupStatus.value === 'pending'

      const resolvedIdentifierPlaceholder =
        props.identifierPlaceholder ??
        (props.identifierMode === 'username'
          ? t('auth.username', undefined, { defaultValue: 'Username' })
          : t('auth.signup.email', undefined, { defaultValue: 'Email (Required)' }))
      const resolvedPasswordPlaceholder =
        props.passwordPlaceholder ??
        t('auth.signup.password', undefined, { defaultValue: 'Password (Required)' })
      const resolvedNamePlaceholder =
        props.namePlaceholder ??
        t('auth.signup.name', undefined, { defaultValue: 'Name (optional)' })
      const backAriaLabel = t('common.goBack', undefined, { defaultValue: 'Go back' })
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
                autocomplete: 'new-password',
                autofocus: props.passwordAutoFocus || undefined,
                minlength: props.minPasswordLength,
                'aria-describedby': props.showPasswordHint ? 'signup-password-hint' : undefined,
                required: true,
                'aria-invalid': props.invalidField === 'password' ? 'true' : undefined,
                placeholder: resolvedPasswordPlaceholder,
              }),
              props.showPasswordHint
                ? h(
                    'p',
                    { id: 'signup-password-hint', class: cm.formHint },
                    t(
                      'forms.minLength',
                      { minLength: props.minPasswordLength },
                      { defaultValue: 'Must be at least {{minLength}} characters' },
                    ),
                  )
                : null,
            ]),
            props.showName
              ? h('div', { class: cm.authField }, [
                  h(FloatingInput, {
                    id: 'signup-name',
                    name: 'name',
                    type: 'text',
                    value: name.value,
                    onValueChange: (val: string) => {
                      name.value = val
                    },
                    autocomplete: 'name',
                    placeholder: resolvedNamePlaceholder,
                  }),
                ])
              : null,
            ...toChildArray(slots.default ? slots.default() : props.children),
            h('div', { class: cm.authButtonRow }, [
              props.showBack && !isBusy
                ? props.onBack
                  ? h(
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
                  : h(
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
                : null,
              h(
                Button,
                {
                  type: 'submit',
                  size: 'lg',
                  color: 'primary',
                  className:
                    isBusy || !props.showBack ? cm.authLoginSubmitFull : cm.authSubmitButton,
                  disabled: isBusy || props.submitDisabled,
                },
                {
                  default: () => [
                    isBusy
                      ? (props.submittingLabel ??
                        t('auth.signup.signingUp', undefined, { defaultValue: 'Signing up...' }))
                      : (props.submitLabel ??
                        t('auth.signup.signUp', undefined, { defaultValue: 'Sign up' })),
                  ],
                },
              ),
            ]),
            displayError
              ? h(
                  'div',
                  { class: cm.authFormError, role: 'alert', 'data-mol-id': 'signup-error' },
                  displayError,
                )
              : null,
          ],
        ),
      ])
    }
  },
})
