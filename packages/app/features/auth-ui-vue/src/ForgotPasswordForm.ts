/**
 * Composable Molecule forgot-password form for Vue apps.
 *
 * @module
 */
import { defineComponent, h, type PropType, ref, type VNode, type VNodeChild } from 'vue'

import { getClassMap } from '@molecule/app-ui'
import { Button, FloatingInput, Icon } from '@molecule/app-ui-vue'
import { Link, toChildArray, usePasswordReset, useTranslation } from '@molecule/app-vue'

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
   * Custom submit handler. When omitted, submits through `@molecule/app-vue`'s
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
  children?: VNodeChild
}

/**
 * Composable Molecule forgot-password form using `<FloatingInput>`, `<Button>`,
 * and standard `cm.auth*` layout classes, with a Back button before and after
 * submission so users are never stranded.
 */
export const ForgotPasswordForm = defineComponent({
  name: 'ForgotPasswordForm',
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
    identifierRequired: {
      type: Boolean,
      default: true,
    },
    identifierAutoFocus: {
      type: Boolean,
      default: false,
    },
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
    continueTo: {
      type: String,
      default: '/reset-password',
    },
    showContinue: {
      type: Boolean,
      default: true,
    },
    submitLabel: String,
    submittingLabel: String,
    successMessage: String,
    identifierId: String,
    noValidate: {
      type: Boolean,
      default: false,
    },
    formatError: {
      type: Function as PropType<(error: unknown) => string>,
      default: undefined,
    },
    onSubmit: {
      type: Function as PropType<(values: ForgotPasswordFormValues) => Promise<void>>,
      default: undefined,
    },
    className: String,
    dataMolId: {
      type: String,
      default: 'forgot-password-form',
    },
    children: null,
  },
  setup(props, { slots }) {
    const cm = getClassMap()
    const { t } = useTranslation()
    const { requestStatus, requestReset } = usePasswordReset()

    const uncontrolledIdentifier = ref(props.defaultIdentifier)
    const getIdentifier = (): string =>
      props.identifier !== undefined ? props.identifier : uncontrolledIdentifier.value
    const setIdentifier = (next: string): void => {
      if (props.identifier === undefined) uncontrolledIdentifier.value = next
      props.onIdentifierChange?.(next)
    }

    const submitting = ref(false)
    const submitted = ref(false)
    const error = ref<string | null>(null)

    const handleSubmit = async (event: Event): Promise<void> => {
      event.preventDefault()
      if (submitting.value || requestStatus.value === 'pending') return
      error.value = null
      submitting.value = true
      const trimmedIdentifier = getIdentifier().trim()
      try {
        if (props.onSubmit) {
          await props.onSubmit({ identifier: trimmedIdentifier })
        } else {
          await requestReset({ email: trimmedIdentifier })
        }
        submitted.value = true
      } catch (caught) {
        error.value = resolveAuthError(
          caught,
          t('auth.forgotPassword.couldNotSendResetLink', undefined, {
            defaultValue: 'Could not send reset link.',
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
        (props.identifierMode === 'username' ? 'forgot-username' : 'forgot-email')
      const isBusy = submitting.value || requestStatus.value === 'pending'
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

      if (submitted.value) {
        return h('div', { class: props.className, 'data-mol-id': props.dataMolId }, [
          h(
            'p',
            { role: 'status', class: cm.authField },
            props.successMessage ??
              t('auth.forgotPassword.success', undefined, {
                defaultValue:
                  'If an account with that email exists, a password reset link has been sent.',
              }),
          ),
          props.showBack || props.showContinue
            ? h('div', { class: cm.authButtonRow }, [
                renderBackControl(),
                props.showContinue
                  ? h(
                      Link,
                      {
                        to: props.continueTo,
                        class: cm.cn(
                          cm.button({ variant: 'solid', color: 'primary', size: 'lg' }),
                          props.showBack ? cm.authSubmitButton : cm.authLoginSubmitFull,
                        ),
                      },
                      {
                        default: () => [
                          t('common.continue', undefined, { defaultValue: 'Continue' }),
                          h(Icon, { name: 'arrow-right', size: 20, className: cm.authArrowIcon }),
                        ],
                      },
                    )
                  : null,
              ])
            : null,
        ])
      }

      const resolvedPlaceholder =
        props.identifierPlaceholder ??
        (props.identifierMode === 'username'
          ? t('auth.username', undefined, { defaultValue: 'Username' })
          : t('auth.forgotPassword.email', undefined, { defaultValue: 'Email' }))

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
                required: props.identifierRequired || undefined,
                placeholder: resolvedPlaceholder,
              }),
            ]),
            ...toChildArray(slots.default ? slots.default() : props.children),
            h('div', { class: cm.authButtonRow }, [
              !isBusy ? renderBackControl() : null,
              h(
                Button,
                {
                  type: 'submit',
                  size: 'lg',
                  color: 'primary',
                  className:
                    isBusy || !props.showBack ? cm.authLoginSubmitFull : cm.authSubmitButton,
                  disabled: isBusy,
                },
                {
                  default: () => [
                    isBusy
                      ? (props.submittingLabel ??
                        t('auth.forgotPassword.submitting', undefined, {
                          defaultValue: 'Submitting...',
                        }))
                      : (props.submitLabel ??
                        t('common.submit', undefined, { defaultValue: 'Submit' })),
                  ],
                },
              ),
            ]),
            error.value
              ? h(
                  'div',
                  { class: cm.authFormError, role: 'alert', 'data-mol-id': 'forgot-error' },
                  error.value,
                )
              : null,
          ],
        ),
      ])
    }
  },
})
