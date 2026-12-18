/**
 * Vue two-step phone verification modal (phone entry with optional
 * re-authentication -> SMS OTP verification with auto-submit and resend cooldown).
 *
 * Vue counterpart of `@molecule/app-phone-verification-react`'s
 * `PhoneVerificationModal` — the same props, DOM, callbacks and service calls.
 *
 * @module
 */

import {
  defineComponent,
  h,
  onUnmounted,
  type PropType,
  type Ref,
  ref,
  type VNodeChild,
  watch,
} from 'vue'

import { serverErrorMessage } from '@molecule/app-http'
import { getClassMap } from '@molecule/app-ui'
import { Alert, Button, Flex, Input, Modal } from '@molecule/app-ui-vue'
import { toChildArray, useHttpClient, useTranslation } from '@molecule/app-vue'

import type {
  PhoneVerificationConfirmOutput,
  PhoneVerificationModalProps,
  PhoneVerificationRequestOutput,
} from './types.js'

/**
 * Reads the string value from an input change event.
 *
 * @param event - The DOM input or change event.
 * @returns The target's string value, or an empty string.
 */
function inputValue(event: Event): string {
  const target = event.target
  return target && 'value' in target && typeof target.value === 'string' ? target.value : ''
}

/**
 * Two-step phone verification modal (phone entry with optional re-authentication →
 * SMS OTP verification with optional auto-submit and resend cooldown).
 *
 * @returns The verification modal component.
 */
export const PhoneVerificationModal = defineComponent({
  name: 'PhoneVerificationModal',
  props: {
    open: {
      type: Boolean,
      required: true,
    },
    onClose: {
      type: Function as PropType<() => void>,
      required: true,
    },
    initialPhone: {
      type: String,
      default: '',
    },
    isChanging: {
      type: Boolean,
      default: false,
    },
    requirePassword: {
      type: Boolean,
      default: false,
    },
    requireTwoFactor: {
      type: Boolean,
      default: false,
    },
    codeLength: {
      type: Number,
      default: 6,
    },
    autoSubmitCode: {
      type: Boolean,
      default: true,
    },
    requestEndpoint: {
      type: String,
      default: '/api/phone-verification/request',
    },
    confirmEndpoint: {
      type: String,
      default: '/api/phone-verification/confirm',
    },
    onRequestCode: Function as PropType<PhoneVerificationModalProps['onRequestCode']>,
    onConfirmCode: Function as PropType<PhoneVerificationModalProps['onConfirmCode']>,
    onVerified: Function as PropType<PhoneVerificationModalProps['onVerified']>,
    className: String,
    dataMolId: String,
    children: null,
  },
  emits: ['close'],
  setup(props, { emit, slots }) {
    const cm = getClassMap()
    const { t } = useTranslation()
    const http = useHttpClient()

    const step: Ref<'phone' | 'code'> = ref('phone')
    const phone: Ref<string> = ref(props.initialPhone)
    const sentPhone: Ref<string> = ref('')
    const displayPhone: Ref<string> = ref('')
    const currentPassword: Ref<string> = ref('')
    const twoFactorCode: Ref<string> = ref('')
    const code: Ref<string> = ref('')
    const loading: Ref<boolean> = ref(false)
    const error: Ref<string> = ref('')
    const resendSeconds: Ref<number> = ref(0)
    let lastAutoSubmittedCode = ''
    let resendTimer: ReturnType<typeof setTimeout> | null = null

    /** Clears any active resend-cooldown timer. */
    const clearResendTimer = (): void => {
      if (resendTimer !== null) {
        clearTimeout(resendTimer)
        resendTimer = null
      }
    }

    /** Notifies the parent that the modal requested to close. */
    const handleClose = (): void => {
      emit('close')
    }

    watch(
      () => [props.open, props.initialPhone] as const,
      ([isOpen, nextInitialPhone]) => {
        if (!isOpen) return
        clearResendTimer()
        step.value = 'phone'
        phone.value = nextInitialPhone
        sentPhone.value = ''
        displayPhone.value = ''
        currentPassword.value = ''
        twoFactorCode.value = ''
        code.value = ''
        error.value = ''
        loading.value = false
        resendSeconds.value = 0
        lastAutoSubmittedCode = ''
      },
    )

    watch(resendSeconds, (seconds) => {
      clearResendTimer()
      if (seconds <= 0) return
      resendTimer = setTimeout(() => {
        resendTimer = null
        resendSeconds.value = Math.max(0, resendSeconds.value - 1)
      }, 1000)
    })

    onUnmounted(() => {
      clearResendTimer()
    })

    /** Validates step 1 fields and requests an SMS verification code. */
    const submitRequest = async (): Promise<void> => {
      const trimmedPhone = phone.value.trim()
      if (!trimmedPhone) {
        error.value = t('phoneVerification.phoneRequired', undefined, {
          defaultValue: 'Enter your phone number.',
        })
        return
      }
      if (props.requirePassword && !currentPassword.value) {
        error.value = t('phoneVerification.passwordRequired', undefined, {
          defaultValue: 'Enter your current password.',
        })
        return
      }
      if (props.requireTwoFactor && !twoFactorCode.value.trim()) {
        error.value = t('phoneVerification.twoFactorRequired', undefined, {
          defaultValue: 'Enter your two-factor code.',
        })
        return
      }

      loading.value = true
      error.value = ''
      const payload = {
        phone: trimmedPhone,
        ...(props.requirePassword ? { currentPassword: currentPassword.value } : {}),
        ...(props.requireTwoFactor ? { twoFactorCode: twoFactorCode.value.trim() } : {}),
      }
      try {
        let result: PhoneVerificationRequestOutput | void
        if (props.onRequestCode) {
          result = await props.onRequestCode(payload)
        } else {
          const res = await http.post<PhoneVerificationRequestOutput>(
            props.requestEndpoint,
            payload,
          )
          result = res.data
        }
        const normalizedPhone = typeof result?.phone === 'string' ? result.phone.trim() : ''
        const nextPhone = normalizedPhone || trimmedPhone
        if (normalizedPhone) {
          phone.value = normalizedPhone
        }
        sentPhone.value = nextPhone
        displayPhone.value = result?.maskedPhone || nextPhone
        code.value = ''
        lastAutoSubmittedCode = ''
        step.value = 'code'
        if (result?.resendAfterSeconds && result.resendAfterSeconds > 0) {
          resendSeconds.value = Math.ceil(result.resendAfterSeconds)
        }
      } catch (err) {
        error.value =
          serverErrorMessage(err) ??
          (err instanceof Error && err.message.trim() ? err.message : null) ??
          t('phoneVerification.requestFailed', undefined, {
            defaultValue: 'Could not send verification code.',
          })
      } finally {
        loading.value = false
      }
    }

    /**
     * Validates and submits the SMS verification code for step 2.
     *
     * @param rawCode - The user-entered verification code string.
     */
    const submitConfirm = async (rawCode: string): Promise<void> => {
      const cleaned = rawCode.replace(/[\s-]+/g, '')
      if (!cleaned) {
        error.value = t('phoneVerification.codeRequired', undefined, {
          defaultValue: 'Enter the verification code.',
        })
        return
      }

      loading.value = true
      error.value = ''
      const targetPhone = sentPhone.value || phone.value.trim()
      const payload = { code: cleaned, phone: targetPhone }
      try {
        let result: PhoneVerificationConfirmOutput | void
        if (props.onConfirmCode) {
          result = await props.onConfirmCode(payload)
        } else {
          const res = await http.post<PhoneVerificationConfirmOutput>(
            props.confirmEndpoint,
            payload,
          )
          result = res.data
        }
        const verifiedPhone = result?.phone || targetPhone
        props.onVerified?.(verifiedPhone)
        handleClose()
      } catch (err) {
        error.value =
          serverErrorMessage(err) ??
          (err instanceof Error && err.message.trim() ? err.message : null) ??
          t('phoneVerification.confirmFailed', undefined, {
            defaultValue: 'Could not verify code.',
          })
      } finally {
        loading.value = false
      }
    }

    /**
     * Handles step 1 form submission.
     *
     * @param event - Form submit event.
     */
    const handleRequestSubmit = (event: Event): void => {
      event.preventDefault()
      void submitRequest()
    }

    /**
     * Handles step 2 form submission.
     *
     * @param event - Form submit event.
     */
    const handleConfirmSubmit = (event: Event): void => {
      event.preventDefault()
      void submitConfirm(code.value)
    }

    /**
     * Updates the verification code value and optionally auto-submits once `codeLength` digits are entered.
     *
     * @param event - Input change event.
     */
    const handleCodeChange = (event: Event): void => {
      const next = inputValue(event)
      code.value = next
      if (error.value) error.value = ''
      const digits = next.replace(/\D/g, '')
      if (
        props.autoSubmitCode &&
        !loading.value &&
        digits.length === props.codeLength &&
        lastAutoSubmittedCode !== digits
      ) {
        lastAutoSubmittedCode = digits
        void submitConfirm(digits)
      }
    }

    return (): VNodeChild => {
      const title = props.isChanging
        ? t('phoneVerification.changeModalTitle', undefined, {
            defaultValue: 'Change phone number',
          })
        : t('phoneVerification.modalTitle', undefined, {
            defaultValue: 'Verify phone number',
          })

      return h(
        Modal,
        {
          open: props.open,
          onClose: handleClose,
          title,
        },
        {
          default: () => [
            h(
              'div',
              {
                class: cm.cn(cm.stack(4), props.className),
                'data-mol-id': props.dataMolId ?? 'phone-verification-modal',
              },
              [
                error.value ? h(Alert, { status: 'error' }, () => [error.value]) : null,
                step.value === 'phone'
                  ? h(
                      'form',
                      { novalidate: true, onSubmit: handleRequestSubmit, class: cm.stack(4) },
                      [
                        h('div', { class: cm.stack(1) }, [
                          h(Input, {
                            type: 'tel',
                            name: 'phone',
                            autoComplete: 'tel',
                            label: t('phoneVerification.phoneLabel', undefined, {
                              defaultValue: 'Phone number',
                            }),
                            placeholder: t('phoneVerification.phonePlaceholder', undefined, {
                              defaultValue: '+1 415 555 2671',
                            }),
                            value: phone.value,
                            onChange: (event: Event) => {
                              phone.value = inputValue(event)
                              if (error.value) error.value = ''
                            },
                            required: true,
                            'data-mol-id': 'phone-verification-phone-input',
                          }),
                          h('p', { class: cm.cn(cm.textSize('xs'), cm.textMuted) }, [
                            t('phoneVerification.phoneHelp', undefined, {
                              defaultValue: 'Include your country code (for example +1).',
                            }),
                          ]),
                        ]),
                        props.requirePassword
                          ? h(Input, {
                              type: 'password',
                              name: 'currentPassword',
                              autoComplete: 'current-password',
                              label: t('phoneVerification.currentPasswordLabel', undefined, {
                                defaultValue: 'Current password',
                              }),
                              value: currentPassword.value,
                              onChange: (event: Event) => {
                                currentPassword.value = inputValue(event)
                                if (error.value) error.value = ''
                              },
                              required: true,
                              'data-mol-id': 'phone-verification-password-input',
                            })
                          : null,
                        props.requireTwoFactor
                          ? h(Input, {
                              type: 'text',
                              name: 'twoFactorCode',
                              inputMode: 'numeric',
                              autoComplete: 'one-time-code',
                              label: t('phoneVerification.twoFactorCodeLabel', undefined, {
                                defaultValue: 'Two-factor code',
                              }),
                              value: twoFactorCode.value,
                              onChange: (event: Event) => {
                                twoFactorCode.value = inputValue(event)
                                if (error.value) error.value = ''
                              },
                              required: true,
                              'data-mol-id': 'phone-verification-2fa-input',
                            })
                          : null,
                        h(Flex, { justify: 'end', gap: 'sm' }, () => [
                          h(
                            Button,
                            { variant: 'ghost', onClick: handleClose, disabled: loading.value },
                            () => [
                              t('phoneVerification.cancel', undefined, { defaultValue: 'Cancel' }),
                            ],
                          ),
                          h(
                            Button,
                            {
                              type: 'submit',
                              loading: loading.value,
                              'data-mol-id': 'phone-verification-send',
                            },
                            () => [
                              loading.value
                                ? t('phoneVerification.sending', undefined, {
                                    defaultValue: 'Sending...',
                                  })
                                : t('phoneVerification.sendCode', undefined, {
                                    defaultValue: 'Send code',
                                  }),
                            ],
                          ),
                        ]),
                      ],
                    )
                  : h(
                      'form',
                      { novalidate: true, onSubmit: handleConfirmSubmit, class: cm.stack(4) },
                      [
                        h('p', { class: cm.textSize('sm') }, [
                          t(
                            'phoneVerification.codeSentTo',
                            { phone: displayPhone.value || sentPhone.value },
                            { defaultValue: 'Enter the verification code sent to {{phone}}.' },
                          ),
                        ]),
                        h(Input, {
                          type: 'text',
                          name: 'code',
                          inputMode: 'numeric',
                          autoComplete: 'one-time-code',
                          label: t('phoneVerification.codeLabel', undefined, {
                            defaultValue: 'Verification code',
                          }),
                          placeholder: t('phoneVerification.codePlaceholder', undefined, {
                            defaultValue: '123456',
                          }),
                          value: code.value,
                          onChange: handleCodeChange,
                          required: true,
                          'data-mol-id': 'phone-verification-code-input',
                        }),
                        h(Flex, { align: 'center', justify: 'between', gap: 'sm' }, () => [
                          h(
                            Button,
                            {
                              variant: 'ghost',
                              size: 'sm',
                              disabled: loading.value || resendSeconds.value > 0,
                              onClick: () => void submitRequest(),
                              'data-mol-id': 'phone-verification-resend',
                            },
                            () => [
                              resendSeconds.value > 0
                                ? t(
                                    'phoneVerification.resendIn',
                                    { seconds: resendSeconds.value },
                                    { defaultValue: 'Resend in {{seconds}}s' },
                                  )
                                : t('phoneVerification.resendCode', undefined, {
                                    defaultValue: 'Resend code',
                                  }),
                            ],
                          ),
                          h(Flex, { gap: 'sm' }, () => [
                            h(
                              Button,
                              {
                                variant: 'ghost',
                                disabled: loading.value,
                                onClick: () => {
                                  step.value = 'phone'
                                  code.value = ''
                                  error.value = ''
                                  lastAutoSubmittedCode = ''
                                },
                                'data-mol-id': 'phone-verification-back',
                              },
                              () => [
                                t('phoneVerification.back', undefined, { defaultValue: 'Back' }),
                              ],
                            ),
                            h(
                              Button,
                              {
                                type: 'submit',
                                loading: loading.value,
                                'data-mol-id': 'phone-verification-confirm',
                              },
                              () => [
                                loading.value
                                  ? t('phoneVerification.verifying', undefined, {
                                      defaultValue: 'Verifying...',
                                    })
                                  : t('phoneVerification.confirmCode', undefined, {
                                      defaultValue: 'Verify code',
                                    }),
                              ],
                            ),
                          ]),
                        ]),
                      ],
                    ),
                ...toChildArray(slots.default ? slots.default() : props.children),
              ],
            ),
          ],
        },
      )
    }
  },
})
